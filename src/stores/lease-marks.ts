import {
  InterruptMode,
  type NewStatusTransition,
  type PauseRequest,
  type StoreClock,
} from "@agboss/core";
import type { ExecutionTree } from "@agboss/core/stores";
import type { ClientSession, Db, Document } from "mongodb";
import { z } from "zod";
import { Collections } from "../connection/collections.js";
import type { MongoConnection } from "../connection/mongodb-connection.js";
import { settled } from "../connection/outcome.js";
import { fencesOf, orSeed, seedStages } from "./tree-fence.js";
import { treeIdOf } from "./keys.js";
import { TokenFields, tokenOf, type LeaseDocument } from "./lease-documents.js";
import { appendStatus } from "./status-log.js";
import {
  NOT_ERASED,
  refusedFirstIn,
  refusedIfErased,
  upsertedUnlessErased,
} from "./erased-marks.js";
import { literal, storeNowOf } from "./store-time.js";

/**
 * The stop and pause marks of a tree on MongoDB (agbossjs/agboss#1341b, #1341c): fields of the
 * tree's fence document in `agboss_tree_fences` (agbossjs/agboss#1336, `tree-fence.ts`:
 * `stopRequestedAt`, `stopMode`, `isExternallyPaused`, `externalPauseReason`, `externalPauseMode`,
 * `fencedThroughToken`), written with the thread's history document in ONE transaction (the
 * database's document is the authority, D6). A tree with no fence document gets a seed one.
 *
 * Every mark is ONE update of the fence document — an update pipeline run by the server on the
 * document as it is, upserting it: no value is read by the client and written back, so two
 * concurrent writers cannot weaken a mark (a lost update):
 *
 * - `stopMode` and `externalPauseMode` only escalate: `immediate` stays `immediate` whatever
 *   order two requests arrive in (`$cond` on the stored value, in the server);
 * - `fencedThroughToken` only rises (`$max`) and is never cleared, nor is `cancelRequestedAt`;
 * - the times of a first request (`stopRequestedAt`) are set only when absent (`$ifNull`).
 *
 * The update answers the document as it was (`returnDocument: "before"`, the same atomic command):
 * that is what says whether this call set or escalated the mark, and so whether it writes a history
 * document. A write that carries a history document runs in a transaction, so both or neither.
 */

type Tree = Pick<ExecutionTree, "tenantId" | "rootExecutionId">;

const leasesOf = (db: Db) => db.collection<LeaseDocument & Document>(Collections.ExecutionLeases);

/** What a mark's update runs on: the database, and the session of the transaction when it has one. */
export interface MarkScope {
  readonly db: Db;
  readonly session?: ClientSession | undefined;
}

/** The scope's session as the option a driver call takes: none outside a transaction. */
export const sessionOf = (scope: MarkScope): { session?: ClientSession } =>
  scope.session === undefined ? {} : { session: scope.session };

/** The clock and the history document a mark writes. */
export interface MarkWrite {
  readonly clock: StoreClock;
  readonly transition?: NewStatusTransition | undefined;
}

/**
 * Runs `run` as one mark: in a transaction when the mark carries a history document (both or
 * neither), else as the one single-document command it is — an unknown outcome read as such.
 */
export function marked<TResult>(
  connection: MongoConnection,
  write: MarkWrite,
  operation: string,
  run: (scope: MarkScope) => Promise<TResult>,
  isTransaction = false,
): Promise<TResult> {
  if (write.transition === undefined && !isTransaction)
    return settled(operation, () => run({ db: connection.db }));
  return connection.inTransaction(({ db, session }) => run({ db, session }));
}

/** The history document of a mark, in the mark's transaction. */
export async function logged(scope: MarkScope, write: MarkWrite): Promise<void> {
  if (write.transition !== undefined && scope.session !== undefined)
    await appendStatus(scope.db, scope.session, write.transition, write.clock.now());
}

/**
 * A mark's update: seeds the document, then sets the mark's own fields; answers the document as it was. Never on an
 * erased tree (agbossjs/agboss#1604): `NOT_ERASED` in the filter, its refusal told from a first write (`erased-marks.ts`).
 */
async function updated(
  scope: MarkScope,
  tree: Tree,
  stage: Document,
  writer: string,
): Promise<Document | null> {
  return upsertedUnlessErased(scope, tree, writer, () =>
    fencesOf(scope.db).findOneAndUpdate(
      { _id: treeIdOf(tree.tenantId, tree.rootExecutionId), ...NOT_ERASED },
      [...seedStages(tree), stage],
      {
        upsert: true,
        returnDocument: "before",
        ...(scope.session === undefined ? {} : { session: scope.session }),
      },
    ),
  );
}

const IMMEDIATE = InterruptMode.Immediate;

/**
 * Marks the stop: once, escalated from `after-step` to `immediate`, never lowered — one update; the
 * history document only when this call set or escalated the mark.
 */
export async function markStop(
  scope: MarkScope,
  tree: Tree,
  mode: InterruptMode,
  write: MarkWrite,
): Promise<void> {
  await refusedFirstIn(scope, tree, "requestStop");
  const stop = {
    $set: {
      stopRequestedAt: orSeed("stopRequestedAt", storeNowOf(write.clock)),
      stopMode: {
        $cond: [
          { $or: [{ $eq: ["$stopMode", IMMEDIATE] }, { $eq: [literal(mode), IMMEDIATE] }] },
          IMMEDIATE,
          literal(mode),
        ],
      },
    },
  };
  const before = await updated(scope, tree, stop, "requestStop");
  const previous = Before.parse(before ?? {}).stopMode;
  const isEscalated = previous === InterruptMode.AfterStep && mode === IMMEDIATE;
  if (previous === undefined || isEscalated) await logged(scope, write);
}

/**
 * The token of the root's lease, read after the lease document is written in the pause's transaction
 * (a read does not lock): a take or a renewal committed meanwhile conflicts with this write and is
 * read on the run again, so the pause fences the token the holder has, never an older one. A tree with
 * no lease yet has none: 0. The pause is the one mark that writes the lease document (a rare write).
 */
export async function lockedRootToken(scope: MarkScope, tree: Tree): Promise<number> {
  if (scope.session === undefined)
    throw new Error("an Immediate pause is written in a transaction");
  const lease = await leasesOf(scope.db).findOneAndUpdate(
    { _id: treeIdOf(tree.tenantId, tree.rootExecutionId) },
    { $inc: { fenceChecks: 1 } },
    { session: scope.session, returnDocument: "after" },
  );
  return lease === null ? 0 : tokenOf(TokenFields.parse(lease));
}

/**
 * Marks the tree paused from outside (`requestPause`) in one update: `immediate` stays `immediate`
 * while paused, the fence rises to the lease's token (`$max`) for an `Immediate` request and is
 * never lowered; the history document only when the tree was not paused already.
 */
export async function markPause(
  scope: MarkScope,
  tree: Tree,
  request: PauseRequest,
  write: MarkWrite,
): Promise<void> {
  const { reason, mode } = request;
  const isImmediate = mode === IMMEDIATE;
  await refusedFirstIn(scope, tree, "requestPause");
  const rootToken = isImmediate ? await lockedRootToken(scope, tree) : 0;
  const before = await updated(
    scope,
    tree,
    {
      $set: {
        isExternallyPaused: true,
        externalPauseReason: reason === undefined ? "$$REMOVE" : literal(reason),
        externalPauseMode: {
          $cond: [
            {
              $and: [
                { $eq: [{ $ifNull: ["$isExternallyPaused", false] }, true] },
                { $eq: ["$externalPauseMode", IMMEDIATE] },
              ],
            },
            IMMEDIATE,
            literal(mode),
          ],
        },
        fencedThroughToken: isImmediate
          ? { $max: [{ $ifNull: ["$fencedThroughToken", 0] }, rootToken] }
          : "$fencedThroughToken",
      },
    },
    "requestPause",
  );
  if (Before.parse(before ?? {}).isExternallyPaused !== true) await logged(scope, write);
}

/**
 * Lifts the pause in one update; the fence stays. The history document only when a pause was lifted. An erased tree's
 * unpause is refused (#1604): unmatched, the document is read to tell an erased tree from one not paused.
 */
export async function liftPause(scope: MarkScope, tree: Tree, write: MarkWrite): Promise<void> {
  await refusedFirstIn(scope, tree, UNPAUSE);
  const lifted = await fencesOf(scope.db).updateOne(
    { _id: treeIdOf(tree.tenantId, tree.rootExecutionId), isExternallyPaused: true, ...NOT_ERASED },
    {
      $set: { isExternallyPaused: false },
      $unset: { externalPauseReason: "", externalPauseMode: "" },
    },
    scope.session === undefined ? {} : { session: scope.session },
  );
  if (lifted.modifiedCount === 1) await logged(scope, write);
  else await refusedIfErased(scope, tree, UNPAUSE);
}

const UNPAUSE = "unpause";

const Before = z.object({
  stopMode: z.enum(InterruptMode).optional(),
  isExternallyPaused: z.boolean().optional(),
});
