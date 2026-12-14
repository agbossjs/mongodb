import {
  ErasureInProgressError,
  ExecutionError,
  type PendingSteer,
  type SteerClaim,
  type SteerRecorded,
  type SteerRecording,
  type StoreClock,
} from "@agboss/core";
import { erasedFencedOf, type ExecutionTree } from "@agboss/core/stores";
import type { ClientSession, Db } from "mongodb";
import { z } from "zod";
import { isStartBlocked } from "./erasure/erasure-blocks.js";
import { treeIdOf } from "./keys.js";
import { appendSteerStatus } from "./steer-status.js";
import { literal } from "./store-time.js";
import { fencesOf, seedStages, type FenceDocument } from "./tree-fence.js";
import { readDocument } from "./unreadable.js";
import { NOT_ERASED, refusedIfErased } from "./erased-marks.js";

/**
 * An operator's pending directive on MongoDB (agbossjs/agboss#1529): the field `pendingSteer` of the tree's
 * fence document (`agboss_tree_fences`), a subdocument with no actor — at most one per tree, beside the
 * external pause and the framework's hold. `recordSteer` is one transaction: the fence document read, the
 * refusals checked in #1336 Decision 46's order (erased for good, an erasure in phase 1 of the keys the call
 * names or the document keeps, a cancel or stop under way, the framework's hold), the directive written with
 * the owner and thread kept where the document has none, and the thread's status-history document. The read
 * and the write are on one document, so a mark, a hold or `markErased` committed in between is a write
 * conflict and the transaction runs again on a snapshot that holds it. A claim and a clear are one
 * conditional command each: the compare-and-set is the server's.
 */

const PendingSteerDocument = z.strictObject({
  steerId: z.string(),
  maskedInstruction: z.string(),
  sealedInstruction: z.string().optional(),
  targetAgent: z.string().optional(),
  createdAt: z.string(),
  claimKey: z.string().optional(),
});

const StoredSteerOf = z.object({ steer: PendingSteerDocument });

/** The ids an unreadable fence document or directive is named by: the tree's. */
const TREE_IDS = { tenantId: "tenantId", rootExecutionId: "rootExecutionId" } as const;

/** What a steer reads of the fence document. */
const SteerFence = z.object({
  erasedAt: z.date().nullish(),
  cancelRequestedAt: z.date().nullish(),
  stopMode: z.string().nullish(),
  holdReason: z.string().nullish(),
  ownerId: z.string().nullish(),
  threadId: z.string().nullish(),
});

/** A stored directive read with its schema: one of another shape is `StoreError.UnreadableRecord`, naming the tree. */
const steerIn = (stored: unknown, tree: ExecutionTree): PendingSteer =>
  readDocument("pending steer", { ...tree, steer: stored }, StoredSteerOf, TREE_IDS).steer;

/** The directive a fence document keeps: `undefined` for none (absent, or `null` after an erasure cleared it). */
export function steerOfDocument(
  found: Pick<FenceDocument, "pendingSteer"> | null,
  tree: ExecutionTree,
): PendingSteer | undefined {
  const stored = found?.pendingSteer;
  return stored === undefined || stored === null ? undefined : steerIn(stored, tree);
}

/** The directive as the document keeps it: only its defined fields (a `null` is never stored for an absent one). */
export const storedSteerOf = (steer: PendingSteer): PendingSteer =>
  PendingSteerDocument.parse(JSON.parse(JSON.stringify(steer)));

type Fence = z.infer<typeof SteerFence> | undefined;

/** `ExecutionError.Erased` for a tree erased for good: no directive is ever written on it. */
function assertNotErased(tree: ExecutionTree, fence: Fence): void {
  if (fence?.erasedAt == null) return;
  const { tenantId, rootExecutionId } = tree;
  throw erasedFencedOf({
    scopeKey: "steer",
    tenantId,
    leaseExecutionId: rootExecutionId,
    rootExecutionId,
    token: 0,
    name: "recordSteer",
  });
}

/** `ErasureInProgressError` while an erasure blocks the keys the call names or the keys the document keeps. */
async function assertNotBlocked(
  scope: { readonly db: Db; readonly session: ClientSession },
  tree: ExecutionTree,
  recording: SteerRecording,
  fence: Fence,
): Promise<void> {
  const { tenantId } = tree;
  const given = { tenantId, ownerId: recording.ownerId, threadId: recording.transition.threadId };
  const kept = {
    tenantId,
    ownerId: fence?.ownerId ?? undefined,
    threadId: fence?.threadId ?? undefined,
  };
  const { db, session } = scope;
  if ((await isStartBlocked(db, session, given)) || (await isStartBlocked(db, session, kept)))
    throw new ErasureInProgressError();
}

/** `AlreadyTerminal` for a tree being cancelled or stopped, `Held` for one the framework holds. */
function assertMoving(fence: Fence): void {
  const isCancelled = fence?.cancelRequestedAt != null;
  if (isCancelled || fence?.stopMode != null)
    throw new ExecutionError.AlreadyTerminal({
      message: `the execution is being ${isCancelled ? "cancelled" : "stopped"}: it takes no directive`,
    });
  if (fence?.holdReason != null)
    throw new ExecutionError.Held({
      message: "the execution is held by the framework: lift the hold before steering it",
    });
}

/** `recordSteer` in the caller's transaction: checked, written with the keys, its status-history document appended. */
export async function recordedSteer(
  scope: { readonly db: Db; readonly session: ClientSession },
  tree: ExecutionTree,
  recording: SteerRecording,
  clock: StoreClock,
): Promise<SteerRecorded> {
  const { db, session } = scope;
  const _id = treeIdOf(tree.tenantId, tree.rootExecutionId);
  const found = await fencesOf(db).findOne({ _id }, { session });
  const fence =
    found === null ? undefined : readDocument("tree fence", found, SteerFence, TREE_IDS);
  assertNotErased(tree, fence);
  await assertNotBlocked(scope, tree, recording, fence);
  assertMoving(fence);
  const stored = steerOfDocument(found, tree);
  await fencesOf(db).updateOne(
    { _id },
    [
      ...seedStages(tree),
      {
        $set: {
          // the owner and thread the steer names, kept where the document has none: an erasure by either finds the tree
          ownerId: { $ifNull: ["$ownerId", literal(recording.ownerId ?? null)] },
          threadId: { $ifNull: ["$threadId", literal(recording.transition.threadId)] },
          pendingSteer: literal(storedSteerOf({ ...recording.steer })),
        },
      },
    ],
    { upsert: true, session },
  );
  await appendSteerStatus(db, session, recording.transition, clock.now());
  // a directive nobody had claimed is superseded by the new one; a claimed one was delivered
  return { superseded: stored?.claimKey === undefined ? stored : undefined };
}

/** `claimSteer`: one conditional update claims an unclaimed `steerId`; else the stored one read for a replay of `claimKey`. */
export async function claimedSteer(
  db: Db,
  tree: ExecutionTree,
  steerId: string,
  claimKey: string,
): Promise<SteerClaim | undefined> {
  const _id = treeIdOf(tree.tenantId, tree.rootExecutionId);
  const claimed = await fencesOf(db).findOneAndUpdate(
    { _id, "pendingSteer.steerId": steerId, "pendingSteer.claimKey": { $exists: false } },
    { $set: { "pendingSteer.claimKey": claimKey } },
    { returnDocument: "after" },
  );
  // matched by its steerId: the document has the directive
  if (claimed !== null) return { steer: steerIn(claimed.pendingSteer, tree), isFirst: true };
  const stored = steerOfDocument(await fencesOf(db).findOne({ _id }), tree);
  return stored?.steerId === steerId && stored.claimKey === claimKey
    ? { steer: stored, isFirst: false }
    : undefined;
}

/**
 * `clearSteer`: the directive removed by one conditional update when it is still `steerId`; the one removed. An erased
 * tree's is refused (#1604): `markErased` cleared it, and unmatched the document is read to tell erased from not there.
 */
export async function clearedSteer(
  db: Db,
  tree: ExecutionTree,
  steerId: string,
): Promise<PendingSteer | undefined> {
  const before = await fencesOf(db).findOneAndUpdate(
    {
      _id: treeIdOf(tree.tenantId, tree.rootExecutionId),
      "pendingSteer.steerId": steerId,
      ...NOT_ERASED,
    },
    [{ $unset: "pendingSteer" }],
    // the driver's default: the document as it was, so the directive removed
  );
  if (before !== null) return steerOfDocument(before, tree);
  await refusedIfErased({ db }, tree, "clearSteer");
  return undefined;
}

/** The tree's directive, one read. */
export async function steerOf(db: Db, tree: ExecutionTree): Promise<PendingSteer | undefined> {
  const found = await fencesOf(db).findOne({ _id: treeIdOf(tree.tenantId, tree.rootExecutionId) });
  return steerOfDocument(found, tree);
}
