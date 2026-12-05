import { ExecutionError } from "@agboss/core";
import type { ClientSession, Db } from "mongodb";
import { Collections } from "../../connection/collections.js";
import { idOf } from "../keys.js";

/**
 * The owner of a thread, kept by itself (agbossjs/agboss#1471, the core's `thread_owners`): one document per tenant and thread,
 * written by the claim of an execution id (and by the creation of a thread) — inserted if absent, its null owner set once, never
 * changed. A claim that names another owner's thread is refused (`ExecutionError.ThreadOwnerMismatch`), so a thread has at most
 * one owner, and an owner's erasure finds the threads it provably holds — those with no record yet too — here and nowhere else.
 */
interface ThreadOwnerDocument {
  _id: string;
  tenantId: string;
  threadId: string;
  owner: string | null;
}

/** Records that `ownerId` (when given) holds the thread, in the caller's transaction (or on its own, one write at a time). */
export async function notedThreadOwner(
  db: Db,
  session: ClientSession | undefined,
  at: {
    readonly tenantId: string;
    readonly threadId: string;
    readonly ownerId: string | undefined;
  },
): Promise<void> {
  const { tenantId, threadId, ownerId } = at;
  const owners = db.collection<ThreadOwnerDocument>(Collections.ThreadOwners);
  const _id = idOf(tenantId, threadId);
  // an upsert: a concurrent first insert is a write conflict of the transaction, which the driver runs again
  await owners.updateOne(
    { _id },
    { $setOnInsert: { tenantId, threadId, owner: null } },
    { upsert: true, session },
  );
  if (ownerId === undefined) return;
  const set = await owners.updateOne(
    { _id, owner: null },
    { $set: { owner: ownerId } },
    { session },
  );
  if (set.matchedCount === 1) return;
  const held = await owners.findOne({ _id }, { session, projection: { owner: 1 } });
  if (held?.owner !== ownerId)
    throw new ExecutionError.ThreadOwnerMismatch({
      message: `Thread "${threadId}" belongs to another owner`,
      details: { thread: threadId },
    });
}
