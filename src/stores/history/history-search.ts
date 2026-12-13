import type { ExecutionHistorySearch } from "@agboss/core/stores";
import { endedStatuses, historyLimitOf, historyPositionOf } from "@agboss/core/stores";
import type { Filter } from "mongodb";
import type { HistoryDocument } from "./history-documents.js";

/**
 * The filter of a history search (agbossjs/agboss#1030) over `agboss_execution_history`, and the keyset
 * past a cursor: `(startedMs, tenantId, executionId)` ascending, byte-ordered (the collections' simple
 * collation) — the order of the core's contract. Only the filters a search names are in the filter, each
 * served by its own compound index (`schema.ts`); the sort is the index's order, never a sort stage.
 */
export interface SearchCommand {
  readonly filter: Filter<HistoryDocument>;
  /** The page size asked; the command reads one more to know whether a next page exists. */
  readonly limit: number;
}

/** The command of a search. A cursor no page gave, or a bad limit, is a `RangeError`. */
export function searchCommandOf(search: ExecutionHistorySearch): SearchCommand {
  const limit = historyLimitOf(search);
  const clauses: Filter<HistoryDocument>[] = [
    { startedMs: { $gte: search.from.getTime(), $lt: search.to.getTime() } },
  ];
  if (search.tenantId !== undefined) clauses.push({ tenantId: search.tenantId });
  if (search.workflow !== undefined) clauses.push({ workflow: search.workflow });
  if (search.routeSignature !== undefined) clauses.push({ route: search.routeSignature });
  if (search.status !== undefined) clauses.push({ status: { $in: [...search.status] } });
  if (search.hasFeedback !== undefined)
    clauses.push({ feedbackCount: search.hasFeedback ? { $gt: 0 } : 0 });
  if (search.hasAnomaly !== undefined)
    clauses.push({ anomalyCount: search.hasAnomaly ? { $gt: 0 } : 0 });
  if (search.cursor !== undefined) {
    const after = historyPositionOf(search.cursor);
    clauses.push({
      $or: [
        { startedMs: { $gt: after.startedMilliseconds } },
        { startedMs: after.startedMilliseconds, tenantId: { $gt: after.tenantId } },
        {
          startedMs: after.startedMilliseconds,
          tenantId: after.tenantId,
          executionId: { $gt: after.executionId },
        },
      ],
    });
  }
  return { filter: { $and: clauses }, limit };
}

/** How many documents one compaction read takes: a bound on the memory and on the time between a read and its write. */
export const COMPACTION_BATCH = 200;

/** The documents a compaction may strip: ended before the cutoff, with no feedback and no mark. */
export const compactableBefore = (cutoff: Date): Filter<HistoryDocument> => ({
  endedAt: { $lt: cutoff },
  status: { $in: [...endedStatuses()] },
  payloadCompacted: false,
  feedbackCount: 0,
  anomalyCount: 0,
});
