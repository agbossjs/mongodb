import { InterruptMode } from "@agboss/core";
import {
  cancelFencedOf,
  cancelTreeOf,
  erasedFencedOf,
  pauseFencedOf,
  stopFencedOf,
  type EffectKey,
} from "@agboss/core/stores";
import type { ClientSession, Db } from "mongodb";
import { z } from "zod";
import { Collections } from "../connection/collections.js";
import { treeIdOf } from "./keys.js";
import type { LeaseDocument } from "./lease-documents.js";
import { TokenFields, tokenOf } from "./lease-documents.js";
import { COUNT_CHECK, fencesOf, orSeed, seedStages, type Tree } from "./tree-fence.js";
import { logged, type MarkScope, type MarkWrite } from "./lease-marks.js";
import { storeNowOf } from "./store-time.js";
import {
  NOT_ERASED,
  refusedFirstIn,
  refusedIfErased,
  upsertedUnlessErased,
} from "./erased-marks.js";

/**
 * The cancel as a fence on MongoDB (agbossjs/agboss#909, #1117, #1336): a tree's durable cancel request
 * is the field `cancelRequestedAt` of the tree's fence document (`tree-fence.ts`, `agboss_tree_fences`)
 * — permanent: no update unsets it, and no lease operation writes the document, so no retention, release,
 * retire, take or takeover touches it. A cancel before the tree's first `acquire` makes the fence document
 * and no lease: the acquire is token 1, no takeover.
 *
 * A read inside a MongoDB transaction does not lock (`fence.ts`), so the check **writes** the tree's fence
 * document first (`fenceChecks` counted up — a real change every time, never a no-op the server skips
 * without locking) and reads the marks after. Every mark (`requestCancel`, `requestStop`, `requestPause`:
 * `lease-marks.ts`) is one single-document update of the same document, outside a transaction or in the
 * mark's own: it waits for a transaction that already wrote the document, or it commits first and the
 * transaction's later write is a `WriteConflict` — a `TransientTransactionError`, so the driver runs the
 * transaction again on a snapshot that holds the mark. Writers of one tree's fence document conflict with
 * each other and run again; the root's lease is not among them (#1336, decision 21).
 */

const leasesOf = (db: Db) => db.collection<LeaseDocument>(Collections.ExecutionLeases);

const Request = z.object({ cancelRequestedAt: z.date().optional() });

/**
 * Marks the tree's cancel at the store's now: once — a repeat keeps the first `cancelRequestedAt`,
 * which nothing ever unsets; an erased tree's is refused (agbossjs/agboss#1604, `erased-marks.ts`). One update that answers the document as it was: the history document
 * (#1341d), in the caller's transaction, is written only when this call set the mark. Bound to a hold's
 * epoch (agbossjs/agboss#1552, `expectedHoldEpoch`), the same one update matches only while the tree is
 * held at exactly that epoch with no lift latched — the check and the mark are one atomic command — and
 * upserts nothing: a tree lifted, cleared, held again or never held is `false`, with nothing written.
 */
export async function markCancel(
  scope: MarkScope,
  tree: Tree,
  write: MarkWrite,
  expectedHoldEpoch?: number,
): Promise<boolean> {
  const isBound = expectedHoldEpoch !== undefined;
  await refusedFirstIn(scope, tree, WRITER);
  const marking = () =>
    fencesOf(scope.db).findOneAndUpdate(
      {
        _id: treeIdOf(tree.tenantId, tree.rootExecutionId),
        ...NOT_ERASED,
        ...(isBound ? heldAtEpoch(expectedHoldEpoch) : {}),
      },
      [
        ...seedStages(tree),
        { $set: { cancelRequestedAt: orSeed("cancelRequestedAt", storeNowOf(write.clock)) } },
      ],
      {
        upsert: !isBound,
        returnDocument: "before",
        ...(scope.session === undefined ? {} : { session: scope.session }),
      },
    );
  const before = isBound
    ? await marking()
    : await upsertedUnlessErased(scope, tree, WRITER, marking);
  if (isBound && before === null) {
    // bound and unmatched: erased (#1604, the refusal), or not held at that epoch any more (or never) — nothing written
    await refusedIfErased(scope, tree, WRITER);
    return false;
  }
  if (Request.parse(before ?? {}).cancelRequestedAt === undefined) await logged(scope, write);
  return true;
}

/** The cancel's name in its refusal (#1604). */
const WRITER = "requestCancel";

/** A fence document that holds its tree at `epoch` with no lift latched (`liftAt` null or absent). */
const heldAtEpoch = (epoch: number) => ({
  holdReason: { $type: "string" as const },
  liftAt: null,
  holdEpoch: epoch,
});

/** What the fences of a write read of its tree's fence document. */
const FenceMarks = z.object({
  erasedAt: z.date().nullish(),
  cancelRequestedAt: z.date().optional(),
  stopMode: z.enum(InterruptMode).optional(),
  fencedThroughToken: z.number().int().optional(),
});

/**
 * The tree's fences of a fenced write, in its transaction, after the lease and — for an effect — the
 * key's lookup, all on the tree's fence document (locked by a write): a pause fenced the root lease
 * through a token (#1341c) — a write of the root's lease at or below it is stale, and so is a child's
 * while the root's current token is the fenced one (a plain unlocked read of the root lease's `token`, only
 * when a fence is set) → `ExecutionPauseFencedError`; an `Immediate` stop with no cancel (#1341b) →
 * `ExecutionStopFencedError`; a cancel request and a key that is not an undo's →
 * `ExecutionError.CancelFenced`. Nothing written or sent.
 */
export async function checkCancel(db: Db, session: ClientSession, key: EffectKey): Promise<void> {
  const tree = cancelTreeOf(key);
  const filter = { _id: treeIdOf(tree.tenantId, tree.rootExecutionId) };
  await fencesOf(db).updateOne(filter, [...seedStages(tree), COUNT_CHECK], {
    upsert: true,
    session,
  });
  const row = FenceMarks.parse(await fencesOf(db).findOne(filter, { session }));
  // an erased tree refuses every fenced write, an undo's too, before any other check (#1471, ADR-0037)
  if (row.erasedAt != null) throw erasedFencedOf(key);
  const fenced = row.fencedThroughToken;
  if (fenced !== undefined && (await isStale(db, session, key, tree, fenced)))
    throw pauseFencedOf(key);
  const isCancelled = row.cancelRequestedAt !== undefined;
  if (!isCancelled && row.stopMode === InterruptMode.Immediate) throw stopFencedOf(key);
  if (key.isCompensation === true) return;
  if (isCancelled) throw cancelFencedOf(key);
}

/** Whether the key's holder is at or below the token a pause fenced: the root's own token, or the root's current one for a child. */
async function isStale(
  db: Db,
  session: ClientSession,
  key: EffectKey,
  tree: Tree,
  fenced: number,
): Promise<boolean> {
  if (key.leaseExecutionId === tree.rootExecutionId) return key.token <= fenced;
  const root = await leasesOf(db).findOne(
    { _id: treeIdOf(tree.tenantId, tree.rootExecutionId) },
    { session },
  );
  return fenced >= (root === null ? 0 : tokenOf(TokenFields.parse(root)));
}
