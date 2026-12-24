import type { EndedTree } from "@agboss/core/stores";
import { z } from "zod";
import { Collections } from "../../connection/collections.js";
import type { MongoConnection } from "../../connection/mongodb-connection.js";
import type { EventDocument, HeadDocument } from "./stream-documents.js";

/** The sweep of expired streams (agbossjs/agboss#1613): only an ended tree's, asked before its documents go. */

/** How many expired heads one page of the read holds. */
const PAGE = 200;

const Tree = z.object({ tenantId: z.string(), rootExecutionId: z.string(), _id: z.string() });

/** One stream removed, when its expiry is still before the cutoff; how many heads went. */
function removedStream(
  connection: MongoConnection,
  tree: z.infer<typeof Tree>,
  cutoff: Date,
): Promise<number> {
  return connection.inTransaction(async ({ db, session }) => {
    const heads = db.collection<HeadDocument>(Collections.ExecutionStreamHeads);
    const still = await heads.findOne(
      { _id: tree._id, expiresAt: { $type: "date", $lt: cutoff } },
      { session, projection: { _id: 1 } },
    );
    if (still === null) return 0;
    await db
      .collection<EventDocument>(Collections.ExecutionStreamEvents)
      .deleteMany({ tenantId: tree.tenantId, rootExecutionId: tree.rootExecutionId }, { session });
    return (await heads.deleteOne({ _id: tree._id }, { session })).deletedCount;
  });
}

/** Removes the streams whose expiry is before `cutoff` and whose tree `isEnded` says ended; how many streams went. */
export async function deletedExpired(
  connection: MongoConnection,
  cutoff: Date,
  isEnded: EndedTree,
): Promise<number> {
  // read through the cursor, a page in memory at a time, however many have expired
  const found = connection.db
    .collection<HeadDocument>(Collections.ExecutionStreamHeads)
    .find(
      { expiresAt: { $type: "date", $lt: cutoff } },
      { projection: { tenantId: 1, rootExecutionId: 1 }, batchSize: PAGE },
    );
  let removed = 0;
  for await (const head of found) {
    const tree = Tree.parse(head);
    // an ended tree stays ended: asked before its documents go, never a live tree's are removed
    if (!(await isEnded({ tenantId: tree.tenantId, rootExecutionId: tree.rootExecutionId })))
      continue;
    removed += await removedStream(connection, tree, cutoff);
  }
  return removed;
}
