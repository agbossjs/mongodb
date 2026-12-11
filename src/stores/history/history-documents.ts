import type { ExecutionHistoryRecord } from "@agboss/core";
import {
  ActorShape,
  actorIdsOf,
  executionHistoryRecordOfJson,
  routeSignatureOf,
  startedMillisecondsOf,
} from "@agboss/core/stores";
import { z } from "zod";
import { guardedActors, type ActorScope } from "../actors/actor-guard.js";
import { parsedOrUnreadable, readDocument } from "../unreadable.js";

/**
 * One kept root execution (agbossjs/agboss#483, #1030, #865): its record as JSON text beside the fields
 * it is found, ordered and paged by. The text holds the record without its `feedback` and `anomalies`:
 * those are arrays of JSON texts of their own on the document, so a `$push` adds one atomically and a
 * save of a finishing execution never replaces them. `startedMs` is the keyset position, written once.
 */
export interface HistoryDocument {
  _id: string;
  tenantId: string;
  executionId: string;
  threadId: string;
  startedAt: Date | null;
  /** The start in UTC milliseconds: the first component of the keyset. Set by the first save, kept. */
  startedMs: number;
  endedAt: Date | null;
  workflow: string;
  /** The route signature of the record's path (`routeSignatureOf`). */
  route: string;
  status: string;
  /** The feedback entries, each as JSON text, in the order given. */
  feedback: string[];
  /** The anomaly marks, each as JSON text, one per code. */
  anomalies: string[];
  /** The codes of `anomalies`, so a mark is added once per code by one conditional update. */
  anomalyCodes: string[];
  feedbackCount: number;
  anomalyCount: number;
  payloadCompacted: boolean;
  /** Counts the rewrites of `record`: a compaction writes only a record it read at this revision. */
  rev: number;
  record: string;
  /** The ids of the actors the record names (`actorIdsOf`), a multikey index: what an anonymisation reads. */
  actorIds?: string[];
}

/** A time of the record (ISO 8601, the framework's `Clock`) as a date. */
const momentOf = (iso: string | undefined): Date | null =>
  iso === undefined ? null : new Date(iso);

/** The record's text: what the document keeps in `record`, without the two arrays kept beside it. */
export const recordTextOf = (record: ExecutionHistoryRecord): string =>
  JSON.stringify({ ...record, feedback: [], anomalies: [] });

/**
 * The fields a save sets, as expressions of an aggregation-pipeline update (a string value is
 * `$literal`, so a text beginning with `$` is no field path). Feedback, anomalies, their codes and the
 * keyset's start are the document's own when it exists (`$ifNull`), the record's when it is new: one
 * statement, so a feedback appended at any moment is never replaced, whatever order they run in.
 */
export const savePipelineOf = (
  record: ExecutionHistoryRecord,
  actorIds: readonly string[] = [],
): readonly Record<string, unknown>[] => {
  const literal = (value: unknown): { $literal: unknown } => ({ $literal: value });
  return [
    {
      $set: {
        tenantId: literal(record.tenantId),
        executionId: literal(record.executionId),
        threadId: literal(record.threadId),
        startedAt: { $ifNull: ["$startedAt", momentOf(record.startedAt)] },
        startedMs: { $ifNull: ["$startedMs", startedMillisecondsOf(record.startedAt)] },
        endedAt: momentOf(record.endedAt),
        workflow: literal(record.workflow.name),
        route: literal(routeSignatureOf(record.path)),
        status: literal(record.status),
        feedback: {
          $ifNull: ["$feedback", literal(record.feedback.map((e) => JSON.stringify(e)))],
        },
        anomalies: {
          $ifNull: ["$anomalies", literal(record.anomalies.map((m) => JSON.stringify(m)))],
        },
        anomalyCodes: { $ifNull: ["$anomalyCodes", literal(record.anomalies.map((m) => m.code))] },
        payloadCompacted: record.payloadCompacted === true,
        rev: { $add: [{ $ifNull: ["$rev", 0] }, 1] },
        record: literal(recordTextOf(record)),
        // the actors the record's kept pauses name (#1471): what an anonymisation finds the document by
        actorIds: literal([...actorIds]),
      },
    },
    { $set: { feedbackCount: { $size: "$feedback" }, anomalyCount: { $size: "$anomalies" } } },
  ];
};

/**
 * A document of `agboss_execution_history` read back: its `record` is the JSON `save` wrote, its
 * `feedback` and `anomalies` the texts beside it. The core reads the whole (#934): the fields the
 * history is found and exported by are checked, and so is every pause of the record and of its
 * children, at any depth. A document that is not one fails with `StoreError.UnreadableRecord`, naming
 * the ids and the field, never half-read.
 */
const Stored = z.object({
  record: z.string(),
  executionId: z.string().optional(),
  startedAt: z.date().nullable().optional(),
  feedback: z.array(z.string()).optional(),
  anomalies: z.array(z.string()).optional(),
});

/** The record of a document. */
export const historyRecordOf = (row: unknown): ExecutionHistoryRecord => {
  const { record, executionId, startedAt, feedback, anomalies } = readDocument(
    "execution history record",
    row,
    Stored,
    { executionId: "executionId" },
  );
  const ids = { executionId };
  const parsed = parsedOrUnreadable("execution history record", record, ids);
  const marks = (what: string, texts: readonly string[] | undefined): unknown[] =>
    (texts ?? []).map((text) => parsedOrUnreadable(what, text, ids));
  const read = executionHistoryRecordOfJson(
    typeof parsed === "object" && parsed !== null
      ? {
          ...parsed,
          feedback: marks("execution history feedback", feedback),
          anomalies: marks("execution history anomaly", anomalies),
        }
      : parsed,
  );
  // the keyset's position never moves: the first start stays whatever a later save of the record says (the record's own text
  // is read whole first, a damaged one is refused)
  return startedAt instanceof Date ? { ...read, startedAt: startedAt.toISOString() } : read;
};

/**
 * The save pipeline of a record whose kept pauses are guarded against an anonymised actor (#1471) — the actor of the tenant's
 * rewrites is never written back — with the ids the guarded record names (`actorIds`, what an anonymisation finds it by).
 */
export async function guardedSavePipeline(
  scope: ActorScope,
  record: ExecutionHistoryRecord,
): Promise<readonly Record<string, unknown>[]> {
  const guarded = await guardedActors(scope, record.tenantId, ActorShape.History, record);
  return savePipelineOf(guarded, actorIdsOf(ActorShape.History, guarded));
}
