import type { PauseRecord } from "@agboss/core";
import { assertValidInstant, type PauseScanAfter } from "@agboss/core/stores";
import type { Db } from "mongodb";
import { Collections } from "../../connection/collections.js";
import { pollDueAt } from "./pause-guards.js";
import { pauseOfDocument, type PauseDocument } from "./pause-documents.js";
import { pastKeyset } from "./pause-scans.js";

/**
 * The pauses whose poll is due at `at` (agbossjs/agboss#1492): pending, `nextPollAt` a date at or before
 * `at`, unclaimed or their claim over, open at `at`; in the order `(nextPollAt, tenantId, pauseId)` past the
 * keyset `after` — the order of the partial index `by_next_poll`, so the scan reads it as it is.
 */
export async function dueForPoll(
  db: Db,
  at: Date,
  limit: number,
  after?: PauseScanAfter,
): Promise<PauseRecord[]> {
  assertValidInstant(at, "at");
  const found = await db
    .collection<PauseDocument>(Collections.Pauses)
    .find({ $and: [pollDueAt(at), pastKeyset("nextPollAt", after)] })
    .sort({ nextPollAt: 1, tenantId: 1, pauseId: 1 })
    .limit(limit)
    .toArray();
  return found.map(pauseOfDocument);
}
