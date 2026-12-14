import {
  type FrameworkHold,
  type FrameworkHoldRequest,
  type HeldTree,
  type HeldTreePage,
  type HeldTreeQuery,
  type NewStatusTransition,
  type StoreClock,
} from "@agboss/core";
import type { Document, Filter } from "mongodb";
import { z } from "zod";
import { treeIdOf } from "./keys.js";
import { heldCursorOf, heldCursorParsed } from "@agboss/core/stores";
import { HoldFields, holdOf } from "./hold-fields.js";
import { lockedRootToken, logged, sessionOf, type MarkScope } from "./lease-marks.js";
import { fencesOf, seedStages, type FenceDocument, type Tree } from "./tree-fence.js";
import { literal } from "./store-time.js";
import { NOT_ERASED, refusedFirstIn, refusedIfErased } from "./erased-marks.js";

/**
 * The framework's hold of a tree on MongoDB (agbossjs/agboss#1458, ADR-0040): the fields `holdReason`,
 * `holdBuild`, `heldAt`, `liftAt` and `holdEpoch` of the tree's fence document, beside the operator's
 * pause (its own slot: neither overwrites the other). Every write is ONE update pipeline of that
 * document, run by the server on the document as it is — a hold is raised only while `holdReason` is
 * none; `holdEpoch` only ever rises; the lift's start (`liftAt`) is latched once. A hold raised
 * `Immediate`-fences the root's lease token like an `Immediate` pause (`fencedThroughToken`, `$max`),
 * read under the lease document's lock, in the raise's transaction with the thread's history document.
 */

/** A field the document holds as a text: a hold is raised while it is. */
const isHeld: Filter<FenceDocument> = { holdReason: { $type: "string" } };

/** Whether the document is free of a hold (the raise's `$cond`). */
const isFree: Document = { $eq: [{ $ifNull: ["$holdReason", null] }, null] };

/** `raised` while free, else what the document holds. */
const whileFree = (raised: unknown, field: string): Document => ({
  $cond: [isFree, raised, { $ifNull: [`$${field}`, null] }],
});

/**
 * Raises the hold in the caller's transaction (see `ExecutionLeaseRepository.raiseFrameworkHold`): the
 * first raise of a free tree sets the reason, the build, the time and the next epoch; a raise of a held
 * tree changes none of them. Writes the history document only when this call raised the hold.
 */
export async function raisedHold(
  scope: MarkScope,
  tree: Tree,
  raise: {
    readonly request: FrameworkHoldRequest;
    readonly clock: StoreClock;
    readonly transition?: NewStatusTransition | undefined;
  },
): Promise<FrameworkHold> {
  // an erased tree is held by nobody (#1604): refused first, in the raise's transaction
  await refusedIfErased(scope, tree, "raiseFrameworkHold");
  const rootToken = await lockedRootToken(scope, tree);
  const now = raise.clock.now().getTime();
  const _id = treeIdOf(tree.tenantId, tree.rootExecutionId);
  const before = await fencesOf(scope.db).findOneAndUpdate(
    { _id, ...NOT_ERASED },
    [
      ...seedStages(tree),
      {
        $set: {
          holdBuild: whileFree(literal(raise.request.heldByBuildId ?? null), "holdBuild"),
          heldAt: whileFree(now, "heldAt"),
          liftAt: whileFree(null, "liftAt"),
          holdEpoch: {
            $cond: [
              isFree,
              { $add: [{ $ifNull: ["$holdEpoch", 0] }, 1] },
              { $ifNull: ["$holdEpoch", 1] },
            ],
          },
          holdReason: { $ifNull: ["$holdReason", literal(raise.request.reason)] },
          fencedThroughToken: { $max: [{ $ifNull: ["$fencedThroughToken", 0] }, rootToken] },
        },
      },
    ],
    { upsert: true, returnDocument: "before", ...sessionOf(scope) },
  );
  const wasHeld = holdOf(HoldFields.parse(before ?? {})) !== undefined;
  if (!wasHeld) await logged(scope, { clock: raise.clock, transition: raise.transition });
  const after = await fencesOf(scope.db).findOne({ _id }, sessionOf(scope));
  const hold = holdOf(HoldFields.parse(after ?? {}));
  if (hold === undefined) throw new Error("the hold just raised is not on its fence document");
  return hold;
}

/** Latches the lift's start once: `liftAt = $ifNull(liftAt, now)` while held; the hold as it is then. */
export async function latchedLift(
  scope: MarkScope,
  tree: Tree,
  now: number,
): Promise<FrameworkHold | undefined> {
  const latched = await fencesOf(scope.db).findOneAndUpdate(
    { _id: treeIdOf(tree.tenantId, tree.rootExecutionId), ...isHeld, ...NOT_ERASED },
    [{ $set: { liftAt: { $ifNull: ["$liftAt", now] } } }],
    { returnDocument: "after" },
  );
  if (latched !== null) return holdOf(HoldFields.parse(latched));
  // unmatched: erased (#1604, the refusal) or not held
  await refusedIfErased(scope, tree, "latchHoldLift");
  return undefined;
}

/** Removes the hold (its epoch stays), in the caller's transaction; the history document only when one was held. */
export async function clearedHold(
  scope: MarkScope,
  tree: Tree,
  clear: { readonly clock: StoreClock; readonly transition?: NewStatusTransition | undefined },
): Promise<void> {
  await refusedFirstIn(scope, tree, CLEAR);
  const cleared = await fencesOf(scope.db).updateOne(
    { _id: treeIdOf(tree.tenantId, tree.rootExecutionId), ...isHeld, ...NOT_ERASED },
    { $set: { holdReason: null, holdBuild: null, heldAt: null, liftAt: null } },
    sessionOf(scope),
  );
  if (cleared.modifiedCount === 1) await logged(scope, clear);
  // unmatched: erased (#1604, the refusal) or not held
  else await refusedIfErased(scope, tree, CLEAR);
}

const CLEAR = "clearFrameworkHold";

const Held = z.object({ tenantId: z.string(), rootExecutionId: z.string() }).and(HoldFields);

/** One page of the held trees, keyset-ordered by `(tenantId, rootExecutionId)` on the partial index `held`. */
export async function heldTreesOf(scope: MarkScope, query: HeldTreeQuery): Promise<HeldTreePage> {
  const after = heldCursorParsed(query.after);
  const clauses: Filter<FenceDocument>[] = [
    isHeld,
    ...(query.tenantId === undefined ? [] : [{ tenantId: query.tenantId }]),
    ...(query.reason === undefined ? [] : [{ holdReason: query.reason }]),
    ...(query.heldByBuildId === undefined ? [] : [{ holdBuild: query.heldByBuildId }]),
    ...(after === undefined
      ? []
      : [
          {
            $or: [
              { tenantId: { $gt: after.tenantId } },
              { tenantId: after.tenantId, rootExecutionId: { $gt: after.rootExecutionId } },
            ],
          },
        ]),
  ];
  const found = await fencesOf(scope.db)
    .find({ $and: clauses })
    .sort({ tenantId: 1, rootExecutionId: 1 })
    .limit(query.limit + 1)
    .toArray();
  const trees = found.flatMap((row): HeldTree[] => {
    const parsed = Held.parse(row);
    const hold = holdOf(parsed);
    return hold === undefined
      ? []
      : [{ tenantId: parsed.tenantId, rootExecutionId: parsed.rootExecutionId, hold }];
  });
  const items = trees.slice(0, query.limit);
  const last = items.at(-1);
  return {
    items,
    ...(trees.length > query.limit && last !== undefined ? { next: heldCursorOf(last) } : {}),
  };
}
