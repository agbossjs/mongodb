import { ExecutionRecordStatus, type QueuedRootExecution } from "@agboss/core";
import type { ClientSession, Collection } from "mongodb";
import type { MongoConnection } from "../../connection/mongodb-connection.js";
import { Collections } from "../../connection/collections.js";
import { rootOf, type RootDocument } from "./root-queue-documents.js";

/**
 * Withdrawing queued roots (agbossjs/agboss#1614): each in one transaction with the read of the row, and each write filtered
 * on the status `Queued`, so a claim and a withdrawal of one row never both win (the loser conflicts and runs again).
 */

/** A queued row removed — or, with a business key, kept `Cancelled` with no payload. Whether this call did it. */
async function withdrawn(
  queue: Collection<RootDocument>,
  session: ClientSession,
  row: RootDocument,
  at: Date,
): Promise<boolean> {
  const filter = { _id: row._id, status: ExecutionRecordStatus.Queued };
  if (row.idempotencyKeyDigest === null)
    return (await queue.deleteOne(filter, { session })).deletedCount === 1;
  const done = await queue.updateOne(
    filter,
    { $set: { status: ExecutionRecordStatus.Cancelled, payload: null, endedAt: at } },
    { session },
  );
  return done.modifiedCount === 1;
}

/** The queued roots of `filter`, withdrawn; the rows as they were. */
export function withdrawnWhere(
  connection: MongoConnection,
  filter: { readonly tenantId: string; readonly threadId?: string; readonly executionId?: string },
  at: Date,
): Promise<readonly QueuedRootExecution[]> {
  return connection.inTransaction(async ({ db, session }) => {
    const queue = db.collection<RootDocument>(Collections.RootExecutionQueue);
    const rows = await queue
      .find({ ...filter, status: ExecutionRecordStatus.Queued }, { session })
      .toArray();
    const gone: QueuedRootExecution[] = [];
    for (const row of rows) if (await withdrawn(queue, session, row, at)) gone.push(rootOf(row));
    return gone;
  });
}
