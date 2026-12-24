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

/** One clean-up: what it finishes, and the work, which says how much it erased as it goes. */
interface CleanUp {
  /** The start of its codes in the log. */
  readonly source: "root-queue" | "execution-stream";
  readonly table: string;
  /** What is counted: rows of the table, or streams of it. */
  readonly unit: "rows" | "streams";
  readonly run: (erased: (count: number) => void) => Promise<void>;
}

/** An error by its class and the server's code; its text may quote a stored value, so it is not logged. */
const kindOf = (error: unknown): string =>
  error instanceof Error
    ? [
        error.name,
        z.object({ code: z.union([z.string(), z.number()]) }).safeParse(error).data?.code,
      ]
        .filter((part) => part !== undefined)
        .join(" ")
    : typeof error;

/**
 * Runs a clean-up and says how much was left behind, when anything was; the count, for the sweep's own. It never rejects: a failure
 * is logged and the next sweep tries again, because the retention that follows must run whatever happened here — a table that
 * only grows would make the clean-up fail for good. What went before the failure is counted.
 */
async function cleanedUp(logger: Logger, clock: Clock, cleanUp: CleanUp): Promise<number> {
  const { source, table, unit } = cleanUp;
  const warn = (what: string, message: string, rows: number): void => {
    logger.write({
      level: LogLevel.Warn,
      code: `${source}.${what}`,
      message,
      time: clock.now(),
      attributes: { table, rows },
    });
  };
  let total = 0;
  try {
    await cleanUp.run((count) => {
      total += count;
    });
  } catch (error) {
    warn(
      "erasure-unfinished",
      `${table} may still hold ${unit} of erased trees: the clean-up failed (${kindOf(error)}); the next sweep tries again`,
      total,
    );
  }
  if (total > 0)
    warn(
      "erasure-finished",
      `${String(total)} ${unit} of ${table} belonged to erased trees and were erased now: their erasure had not removed them ` +
        "(an instance of an older version ran it, or it is still running)",
      total,
    );
  return total;
}

/** Erases what is left of erased trees in the root queue: a keyed root is tombstoned, any other deleted; how many. */
export function finishedRootQueue(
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
  return cleanedUp(logger, clock, {
    source: "root-queue",
    table: Collections.RootExecutionQueue,
    unit: "rows",
    run: async (erased) => {
      for await (const ids of erasedAmong(db, read)) {
        const ofErasedTrees: Document = { _id: { $in: [...ids] } };
        const { deleted, tombstoned } = await erasedRoots(db, ofErasedTrees);
        erased(deleted + tombstoned);
      }
    },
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
export function finishedStreams(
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
  return cleanedUp(logger, clock, {
    source: "execution-stream",
    table: Collections.ExecutionStreamHeads,
    unit: "streams",
    run: async (erased) => {
      for await (const ids of erasedAmong(connection.db, read))
        for (const id of ids) erased(await deletedStream(connection, id));
    },
  });
}
