import type { NewTurn, Turn } from "@agboss/core";
import type { StatusContext } from "@agboss/core/stores";
import { Collections } from "../../connection/collections.js";
import type { MongoConnection } from "../../connection/mongodb-connection.js";
import { nextSequence } from "../sequence.js";
import { recordOf, type RecordDocument } from "./record-documents.js";
import { insertedIn, LOCK_FOR_CHECK, storedTurnOf, touched } from "./record-writes.js";

/**
 * A run's record written once (agbossjs/agboss#1614, ADR-0045). The check and the insert are one transaction that first writes
 * the thread's document (`touched` with `LOCK_FOR_CHECK`): of an ingress and a worker that come at once, the second conflicts
 * with the first, is run again, and finds its record — so a run has one record, with no unique index over the records that
 * were written before (a build that fails on a duplicate, a stop of every instance). A record of the run in another thread
 * is found too: the read is by tenant and run, not by thread.
 */
export async function appendRecordIfRunAbsent(
  connection: MongoConnection,
  record: NewTurn,
  write: { readonly now: Date; readonly context?: StatusContext | undefined },
): Promise<{ readonly turn: Turn; readonly isNew: boolean }> {
  const stored = storedTurnOf(record, write.now);
  const seq = await nextSequence(connection.db, Collections.ExecutionRecords);
  return connection.inTransaction(async ({ db, session }) => {
    if (!(await touched(db, session, stored, write.now, LOCK_FOR_CHECK)))
      throw new Error("the thread was swept: its owner restarts it by creating it again");
    if (stored.runId !== null) {
      const there = await db
        .collection<RecordDocument>(Collections.ExecutionRecords)
        .findOne(
          { tenantId: stored.tenantId, runId: stored.runId },
          { session, sort: { seq: -1 } },
        );
      if (there !== null) return { turn: recordOf(there), isNew: false };
    }
    await insertedIn(db, session, stored, { seq, ...write });
    return { turn: stored, isNew: true };
  });
}
