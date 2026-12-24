import type { ExecutionStreamSlice } from "@agboss/core";
import { Collections } from "../../connection/collections.js";
import type { MongoConnection } from "../../connection/mongodb-connection.js";
import { refusedIfErased } from "../erased-marks.js";
import { idOf } from "../keys.js";
import type { EventDocument, HeadDocument } from "./stream-documents.js";
import { headOf, sliceOf } from "./stream-documents.js";

/** `readAfter` (agbossjs/agboss#1613): the erased check, the head and the events read in one transaction, so they agree. */
export function readAfterIn(
  connection: MongoConnection,
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
  after: number,
  limit: number,
): Promise<ExecutionStreamSlice | undefined> {
  return connection.inTransaction(async ({ db, session }) => {
    await refusedIfErased({ db, session }, tree, "readExecutionStream");
    const head = await db
      .collection<HeadDocument>(Collections.ExecutionStreamHeads)
      .findOne({ _id: idOf(tree.tenantId, tree.rootExecutionId) }, { session });
    if (head === null) return undefined;
    const events = await db
      .collection<EventDocument>(Collections.ExecutionStreamEvents)
      .find(
        { tenantId: tree.tenantId, rootExecutionId: tree.rootExecutionId, seq: { $gt: after } },
        { session },
      )
      .sort({ seq: 1 })
      .limit(limit)
      .toArray();
    return sliceOf(headOf(head), events);
  });
}
