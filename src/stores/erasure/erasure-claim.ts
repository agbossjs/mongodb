import { ErasureInProgressError, ExecutionError, type ExecutionIdentity } from "@agboss/core";
import { erasedFencedOf } from "@agboss/core/stores";
import type { ClientSession, Db } from "mongodb";
import { Collections } from "../../connection/collections.js";
import { idOf, treeIdOf } from "../keys.js";
import { fencesOf, type FenceDocument } from "../tree-fence.js";
import { isStartBlocked } from "./erasure-blocks.js";

/** The execution id document: its tenant and the root of its tree (agbossjs/agboss#1471, how an unkeyed tree is found). */
interface ExecutionIdDocument {
  _id: string;
  tenantId: string;
  rootExecutionId: string;
}

/**
 * Refuses a claim that names another owner's thread (`ExecutionError.ThreadOwnerMismatch`), as PostgreSQL does: the thread
 * document is the record of who owns a thread (no document, or one with no owner: not another's). Read in the claim's own
 * transaction; the thread document's owner is written once by its first insert and never changed.
 */
async function assertOwnThread(
  db: Db,
  session: ClientSession,
  identity: ExecutionIdentity,
): Promise<void> {
  const { tenantId, ownerId, threadId } = identity;
  if (ownerId === undefined || threadId === undefined) return;
  const thread = await db
    .collection<{ _id: string; owner?: string | null }>(Collections.Threads)
    .findOne({ _id: idOf(tenantId, threadId) }, { session, projection: { owner: 1 } });
  const owner = thread?.owner ?? null;
  if (owner !== null && owner !== ownerId)
    throw new ExecutionError.ThreadOwnerMismatch({
      message: `Thread "${threadId}" belongs to another owner`,
      details: { thread: threadId },
    });
}

/**
 * Refuses a claim for an erased tree (`ExecutionError.Erased`) or for keys an erasure blocks
 * (`ErasureInProgressError`): the claim's own keys and the keys the root's fence document carries.
 */
async function assertClaimable(
  db: Db,
  session: ClientSession,
  identity: ExecutionIdentity,
  fence: FenceDocument | null,
): Promise<void> {
  const { tenantId, ownerId, threadId } = identity;
  const root = identity.rootExecutionId ?? identity.executionId;
  await assertOwnThread(db, session, identity);
  if (fence?.erasedAt != null)
    throw erasedFencedOf({
      scopeKey: "claim",
      tenantId,
      leaseExecutionId: identity.executionId,
      rootExecutionId: root,
      token: 0,
      name: "claimExecutionId",
    });
  const rootKeys = {
    tenantId,
    ownerId: fence?.ownerId ?? undefined,
    threadId: fence?.threadId ?? undefined,
  };
  const isBlocked =
    (await isStartBlocked(db, session, { tenantId, ownerId, threadId })) ||
    (await isStartBlocked(db, session, rootKeys));
  if (isBlocked) throw new ErasureInProgressError();
}

/** The tree's fence document carries the owner and thread it was started for (only where it has none). */
async function keyedFence(
  db: Db,
  session: ClientSession,
  identity: ExecutionIdentity,
  root: string,
): Promise<void> {
  const { tenantId, ownerId, threadId } = identity;
  if (ownerId === undefined && threadId === undefined) return;
  await fencesOf(db).updateOne(
    { _id: treeIdOf(tenantId, root) },
    [
      {
        $set: {
          tenantId: { $ifNull: ["$tenantId", { $literal: tenantId }] },
          rootExecutionId: { $ifNull: ["$rootExecutionId", { $literal: root }] },
          ownerId: { $ifNull: ["$ownerId", ownerId ?? null] },
          threadId: { $ifNull: ["$threadId", threadId ?? null] },
        },
      },
    ],
    { upsert: true, session },
  );
}

/**
 * The claim in the caller's transaction: the root's fence read, the erased and blocked checks, the id inserted once
 * with the tree it belongs to, the fence document's keys.
 */
export async function claimedWithKeys(
  db: Db,
  session: ClientSession,
  identity: ExecutionIdentity,
): Promise<boolean> {
  const root = identity.rootExecutionId ?? identity.executionId;
  const fence = await fencesOf(db).findOne({ _id: treeIdOf(identity.tenantId, root) }, { session });
  await assertClaimable(db, session, identity, fence);
  const ids = db.collection<ExecutionIdDocument>(Collections.ExecutionIds);
  if (
    (await ids.findOne({ _id: identity.executionId }, { session, projection: { _id: 1 } })) !== null
  )
    return false;
  await ids.insertOne(
    { _id: identity.executionId, tenantId: identity.tenantId, rootExecutionId: root },
    { session },
  );
  await keyedFence(db, session, identity, root);
  return true;
}
