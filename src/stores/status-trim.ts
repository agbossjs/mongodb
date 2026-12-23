import type { ClientSession, Db } from "mongodb";
import { z } from "zod";
import { Collections } from "../connection/collections.js";
import type { TransitionDocument } from "./status-log.js";

interface Thread {
  readonly tenantId: string;
  readonly threadId: string;
}

/**
 * Removes the rows of the thread's history from before `since`, but not the transition into the state
 * the thread was in then: its last row from before `since` stays, so the next transition's `seq` and
 * `fromStatus` still continue it (agbossjs/agboss#1689). How many rows went. One transaction's worth
 * of work for the caller: the row the cut keeps is read and the rows below it removed together.
 */
export async function trimmedStatus(
  db: Db,
  thread: Thread,
  since: Date,
  session?: ClientSession,
): Promise<number> {
  const options = session === undefined ? {} : { session };
  const kept = await db
    .collection<TransitionDocument>(Collections.ThreadStatusTransitions)
    .findOne(
      { tenantId: thread.tenantId, threadId: thread.threadId, at: { $lt: since } },
      { ...options, sort: { seq: -1 }, projection: { seq: 1 } },
    );
  if (kept === null) return 0;
  const { seq } = z.object({ seq: z.number().int() }).parse(kept);
  const removed = await db
    .collection<TransitionDocument>(Collections.ThreadStatusTransitions)
    .deleteMany(
      { tenantId: thread.tenantId, threadId: thread.threadId, seq: { $lt: seq } },
      options,
    );
  return removed.deletedCount;
}
