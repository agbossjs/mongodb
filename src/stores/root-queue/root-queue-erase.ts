import { ExecutionRecordStatus, type ErasureTarget, type StoreErasure } from "@agboss/core";
import { Collections } from "../../connection/collections.js";
import type { MongoConnection } from "../../connection/mongodb-connection.js";
import { ROOT_EXECUTION_QUEUE_DATA_MAP } from "../erasure/data-maps-queue.js";
import { filterOf, reachOf } from "../erasure/erase-reach.js";

/**
 * The erasure of the root queue (agbossjs/agboss#1471, ADR-0037, #1614): the rows the scope selects, by the map's keys. A row
 * with no business key has nothing a replay would be refused by: deleted outright. A keyed row is tombstoned — its payload gone,
 * `erased` raised, the key and the mark kept — and one still queued or running ends there (`cancelled`, ended at its queuing
 * when it had not ended), so no claim takes it and no worker's end reaches it. Each command is one conditional multi-document
 * write, safe to run again.
 */
export const erasedRootQueue =
  (connection: () => MongoConnection) =>
  async (target: ErasureTarget): Promise<StoreErasure> => {
    const name = Collections.RootExecutionQueue;
    const map = ROOT_EXECUTION_QUEUE_DATA_MAP.collections[name];
    const { db } = connection();
    const filter = map === undefined ? undefined : filterOf(map, target, await reachOf(db, target));
    if (filter === undefined)
      return { erased: {}, tombstoned: {}, cleared: {}, notSelected: [name] };
    const documents = db.collection(name);
    const gone = await documents.deleteMany({ $and: [filter, { idempotencyKeyDigest: null }] });
    const open = {
      $in: ["$status", [ExecutionRecordStatus.Queued, ExecutionRecordStatus.Running]],
    };
    const tombstoned = await documents.updateMany(filter, [
      {
        $set: {
          payload: null,
          erased: true,
          endedAt: { $cond: [open, { $ifNull: ["$endedAt", "$queuedAt"] }, "$endedAt"] },
          status: { $cond: [open, ExecutionRecordStatus.Cancelled, "$status"] },
        },
      },
    ]);
    return {
      erased: gone.deletedCount > 0 ? { [name]: gone.deletedCount } : {},
      tombstoned: { [name]: tombstoned.modifiedCount },
      cleared: {},
      notSelected: [],
    };
  };
