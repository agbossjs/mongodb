import { LogLevel, type Clock, type Logger } from "@agboss/core";
import type { Db, Document } from "mongodb";
import { z } from "zod";
import { Collections } from "../../connection/collections.js";
import type { MongoConnection } from "../../connection/mongodb-connection.js";
import type { EventDocument, HeadDocument } from "../execution-stream/stream-documents.js";
import type { RootDocument } from "../root-queue/root-queue-documents.js";
import { erasedRoots } from "../root-queue/root-queue-erase.js";
import { fencesOf } from "../tree-fence.js";

/**
 * What an erasure run by an instance of an older version left behind (agbossjs/agboss#1628). That instance does not know the
 * collections of this version: during a rollout its erasure marks the tree, reports that it is done, and leaves the tree's
 * documents here. The mark is irreversible, so a sweep of this version finds them and finishes the erasure, whatever their time: a
 * clean-up of erased data depends on no retention. Every find is logged as a count, with no key of a person: an
 * earlier report came too early, or the erasure is still running and this sweep was first.
 */

/** How many documents one read looks at. */
const BATCH = 500;

const Id = z.object({ _id: z.string() });

/**
 * Of the documents of trees `read` pages by `_id` — the key of the tree, the same as its fence document's — the ids whose tree
 * is erased, a page at a time. Two reads by `_id`, not a `$lookup`, which a sharded cluster runs only when both are co-located.
 */
async function* erasedAmong(
  db: Db,
  read: (after: string) => Promise<readonly unknown[]>,
): AsyncGenerator<readonly string[]> {
  let after = "";
  for (;;) {
    const ids = (await read(after)).map((found) => Id.parse(found)._id);
    const last = ids.at(-1);
    if (last === undefined) return;
    const erased = await fencesOf(db)
      .find({ _id: { $in: ids }, erasedAt: { $type: "date" } }, { projection: { _id: 1 } })
      .toArray();
    if (erased.length > 0) yield erased.map((fence) => fence._id);
    after = last;
  }
}

/** What a sweep found of erased trees, and where. */
interface Found {
  readonly code: string;
  readonly table: string;
  /** What is counted: rows of the table, or streams of it. */
  readonly unit: "rows" | "streams";
  readonly count: number;
}

/** Says how much was left behind, when anything was; the count, for the sweep's own. */
function told(logger: Logger, clock: Clock, found: Found): number {
  const { code, table, unit, count } = found;
  if (count > 0)
    logger.write({
      level: LogLevel.Warn,
      code,
      message:
        `${String(count)} ${unit} of ${table} belonged to erased trees and were erased now: their erasure had not removed them ` +
        "(an instance of an older version ran it, or it is still running)",
      time: clock.now(),
      attributes: { table, rows: count },
    });
  return count;
}

/** Erases what is left of erased trees in the root queue: a keyed root is tombstoned, any other deleted; how many. */
export async function finishedRootQueue(
  { db }: Pick<MongoConnection, "db">,
  logger: Logger,
  clock: Clock,
): Promise<number> {
  const queue = db.collection<RootDocument>(Collections.RootExecutionQueue);
  const read = (after: string): Promise<readonly unknown[]> =>
    queue
      .find({ _id: { $gt: after }, erased: { $ne: true } }, { projection: { _id: 1 } })
      .sort({ _id: 1 })
      .limit(BATCH)
      .toArray();
  let count = 0;
  for await (const ids of erasedAmong(db, read)) {
    const ofErasedTrees: Document = { _id: { $in: [...ids] } };
    const { deleted, tombstoned } = await erasedRoots(db, ofErasedTrees);
    count += deleted + tombstoned;
  }
  return told(logger, clock, {
    code: "root-queue.erasure-finished",
    table: Collections.RootExecutionQueue,
    unit: "rows",
    count,
  });
}

/** One erased tree's stream deleted, its events with its head; how many heads. */
function deletedStream(connection: MongoConnection, _id: string): Promise<number> {
  return connection.inTransaction(async ({ db, session }) => {
    const heads = db.collection<HeadDocument>(Collections.ExecutionStreamHeads);
    const head = await heads.findOne({ _id }, { session });
    if (head === null) return 0;
    const { tenantId, rootExecutionId } = head;
    await db
      .collection<EventDocument>(Collections.ExecutionStreamEvents)
      .deleteMany({ tenantId, rootExecutionId }, { session });
    return (await heads.deleteOne({ _id }, { session })).deletedCount;
  });
}

/** Deletes the streams of erased trees; how many streams. */
export async function finishedStreams(
  connection: MongoConnection,
  logger: Logger,
  clock: Clock,
): Promise<number> {
  const heads = connection.db.collection<HeadDocument>(Collections.ExecutionStreamHeads);
  const read = (after: string): Promise<readonly unknown[]> =>
    heads
      .find({ _id: { $gt: after } }, { projection: { _id: 1 } })
      .sort({ _id: 1 })
      .limit(BATCH)
      .toArray();
  let count = 0;
  for await (const ids of erasedAmong(connection.db, read))
    for (const id of ids) count += await deletedStream(connection, id);
  return told(logger, clock, {
    code: "execution-stream.erasure-finished",
    table: Collections.ExecutionStreamHeads,
    unit: "streams",
    count,
  });
}
