import { ExecutionRecordStatus } from "@agboss/core";
import type { Collection, Db } from "mongodb";
import { z } from "zod";
import { Collections } from "../../connection/collections.js";
import type { MongoConnection } from "../../connection/mongodb-connection.js";
import { trimmedStatus } from "../status-trim.js";
import type { RecordDocument } from "./record-documents.js";

/**
 * The sliding window of an active thread (agbossjs/agboss#1661, #1689): a thread that never goes idle is never reached by the
 * idle sweep, so its finished records are pruned where they are written. What hangs on a pruned record goes with it: the pause
 * answers of its run, and the thread's status history from before the oldest record kept — but the transition into the state the
 * thread was in then.
 */

/** The statuses of a record that ended: only these are ever removed; a `running`, `paused` or `queued` one is left. */
const ENDED_STATUSES: readonly ExecutionRecordStatus[] = [
  ExecutionRecordStatus.Answered,
  ExecutionRecordStatus.Failed,
  ExecutionRecordStatus.Cancelled,
  ExecutionRecordStatus.Stopped,
  ExecutionRecordStatus.Guarded,
];

const Position = z.object({ seq: z.number().int() });
const Covered = z.object({ toSeq: z.number() });
const Due = z.object({ _id: z.string(), seq: z.number().int(), runId: z.string().nullable() });

interface Thread {
  readonly tenantId: string;
  readonly threadId: string;
}

const recordsIn = (db: Db): Collection<RecordDocument> =>
  db.collection<RecordDocument>(Collections.ExecutionRecords);

/** The `seq` at or below which a record is older than the newest `keepLatest` of the thread; 0 when there are not so many. */
async function olderThanNewest(db: Db, thread: Thread, keepLatest: number): Promise<number> {
  const [found] = await recordsIn(db)
    .find(thread, { projection: { seq: 1 } })
    .sort({ seq: -1 })
    .skip(keepLatest)
    .limit(1)
    .toArray();
  return found === undefined ? 0 : Position.parse(found).seq;
}

/** The `seq` of the newest record a compaction's summaries cover, 0 when it summarised none. */
async function coveredBy(db: Db, thread: Thread, memory: string): Promise<number> {
  const last = await db
    .collection(Collections.ExecutionSummaries)
    .findOne(
      { ...thread, memory, toSeq: { $ne: null } },
      { sort: { toSeq: -1 }, projection: { toSeq: 1 } },
    );
  return last === null ? 0 : Covered.parse(last).toSeq;
}

/**
 * Removes the record if it is still ended (one that moved since is left) and, with it, the pause answers of its run unless
 * another record of that run stays: one transaction, so an answer never outlives its record nor goes while the record stays.
 */
async function removed(
  connection: MongoConnection,
  thread: Thread,
  turn: { readonly id: string; readonly runId: string | null },
): Promise<number> {
  return connection.inTransaction(async ({ db, session }) => {
    const gone = await recordsIn(db).deleteOne(
      { _id: turn.id, status: { $in: [...ENDED_STATUSES] } },
      { session },
    );
    if (turn.runId !== null) {
      const stays = await recordsIn(db).countDocuments(
        { tenantId: thread.tenantId, runId: turn.runId },
        { session, limit: 1 },
      );
      if (stays === 0)
        await db
          .collection(Collections.PauseAnswers)
          .deleteMany({ tenantId: thread.tenantId, rootExecutionId: turn.runId }, { session });
    }
    return gone.deletedCount;
  });
}

/** `pruneThreadTurns`: how many records went. */
export async function pruneThread(
  connection: MongoConnection,
  thread: Thread,
  keepLatest: number,
  options: {
    readonly compactions: readonly string[];
    readonly isPinned:
      ((tree: { tenantId: string; rootExecutionId: string }) => Promise<boolean>) | undefined;
  },
): Promise<number> {
  if (!Number.isInteger(keepLatest) || keepLatest < 1)
    throw new RangeError("keepLatest is a whole number from 1");
  const { db } = connection;
  // a record a compaction has not summarised yet is still to be read by it: never removed
  const limit = Math.min(
    await olderThanNewest(db, thread, keepLatest),
    ...(await Promise.all(options.compactions.map((memory) => coveredBy(db, thread, memory)))),
  );
  const due = await recordsIn(db)
    .find(
      { ...thread, seq: { $lte: limit }, status: { $in: [...ENDED_STATUSES] } },
      { projection: { seq: 1, runId: 1 } },
    )
    .sort({ seq: 1 })
    .toArray();
  let total = 0;
  for (const found of due) {
    const { _id: id, runId } = Due.parse(found);
    // a record something else still reads its outcome from (an A2A task not settled) is kept
    if (
      runId !== null &&
      (await options.isPinned?.({ tenantId: thread.tenantId, rootExecutionId: runId }))
    )
      continue;
    total += await removed(connection, thread, { id, runId });
  }
  // the status history of an active thread grows by two rows a run: it keeps what the records kept reach back to, and the
  // transition into the state it was in then, so its last row is never removed
  const [oldest] = await recordsIn(db)
    .find(thread, { projection: { createdAt: 1 } })
    .sort({ seq: 1 })
    .limit(1)
    .toArray();
  if (oldest !== undefined)
    await connection.inTransaction(({ session }) =>
      trimmedStatus(db, thread, z.object({ createdAt: z.date() }).parse(oldest).createdAt, session),
    );
  return total;
}
