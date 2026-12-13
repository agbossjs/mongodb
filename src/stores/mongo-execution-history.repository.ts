import {
  ExecutionHistoryRepository,
  AllowInProcessState,
  Injectable,
  type DataMap,
  type ExecutionAnomalyMark,
  type ExecutionFeedbackEntry,
  type ExecutionHistoryRecord,
  type ExecutionSteerEntry,
} from "@agboss/core";
import * as Actors from "./actors/actor-anonymise.js";
import {
  compactedRecordOf,
  historyCursorOf,
  type ExecutionHistorySearch,
  type Page,
} from "@agboss/core/stores";
import type { Collection, Filter } from "mongodb";
import { Collections } from "../connection/collections.js";
import { MongoConnection } from "../connection/mongodb-connection.js";
import {
  historyRecordOf,
  recordTextOf,
  guardedSavePipeline,
  savePipelineOf,
  type HistoryDocument,
} from "./history/history-documents.js";
import { COMPACTION_BATCH, compactableBefore, searchCommandOf } from "./history/history-search.js";
import { recordedHistorySteer } from "./history/history-steers.js";
import { idOf } from "./keys.js";
import { EXECUTION_HISTORY_DATA_MAP } from "./erasure/data-maps-trees.js";
import { erasingBy } from "./erasure/erase-by-map.js";
import { assertNotErased } from "./erasure/erasure-guard.js";

export type { HistoryDocument } from "./history/history-documents.js";

/**
 * `ExecutionHistoryRepository` on MongoDB (agbossjs/agboss#483, #527, #1030, #865): one document per
 * kept root execution, `_id` its tenant and execution, its record as JSON text beside the fields it is
 * found, ordered and paged by (`history-documents.ts`). Every operation is one single-document command,
 * atomic by itself, so the races of a finishing save, an `appendFeedback`, a `markAnomaly` and a
 * compaction end the same in either order: `save` is one pipeline update that keeps the document's own
 * feedback, anomalies and first start; `appendFeedback` and `markAnomaly` are one conditional `$push`
 * each; a compaction rewrites a document only under the revision and the empty feedback and anomaly
 * counts it read (a compare-and-set), so a feedback appended meanwhile is never lost and the record is
 * left to the next sweep. `query` is a keyset over `(startedMs, tenantId, executionId)`, byte-ordered
 * (the simple collation): no `skip()`. The sweep removes only ended documents, by the `Clock`'s cutoff.
 */
@AllowInProcessState({ reason: Actors.ACTOR_KEY_REASON })
@Injectable({ deps: [MongoConnection], effect: "writes-db" })
export class MongoExecutionHistoryRepository extends ExecutionHistoryRepository {
  /** What this store keeps and what an erasure does to it (agbossjs/agboss#1470). */
  static readonly dataMap: DataMap = EXECUTION_HISTORY_DATA_MAP;

  /** Executes the data map's erasure for the scope (agbossjs/agboss#1471). */
  readonly eraseData = erasingBy(() => this.connection, EXECUTION_HISTORY_DATA_MAP);

  /** The write guard's key, and the anonymisation of an actor in the kept records (#1471). */
  readonly bindActorKeyring = Actors.bindingActorKeyring(() => this.connection);
  readonly anonymiseActor = Actors.anonymisingActors(() => this.connection, "history");

  constructor(private readonly connection: MongoConnection) {
    super();
  }

  get #history(): Collection<HistoryDocument> {
    return this.connection.db.collection<HistoryDocument>(Collections.ExecutionHistory);
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  async save(record: ExecutionHistoryRecord): Promise<void> {
    // the pipeline is built first: a start that is no instant is a RangeError before any command
    savePipelineOf(record);
    // the erased check and the write are one transaction (#1471, D25): an erased tree keeps no history
    await this.connection.inTransaction(async ({ db, session }) => {
      await assertNotErased(
        db,
        session,
        { tenantId: record.tenantId, rootExecutionId: record.rootExecutionId },
        "executionHistory.save",
      );
      const pipeline = await guardedSavePipeline({ db, session }, record);
      await this.#history.updateOne(
        { _id: idOf(record.tenantId, record.executionId) },
        [...pipeline],
        { upsert: true, session },
      );
    });
  }

  async appendFeedback(
    tenantId: string,
    executionId: string,
    entry: ExecutionFeedbackEntry,
  ): Promise<boolean> {
    const written = await this.#history.updateOne(
      { _id: idOf(tenantId, executionId) },
      { $push: { feedback: JSON.stringify(entry) }, $inc: { feedbackCount: 1 } },
    );
    return written.matchedCount > 0;
  }

  async markAnomaly(
    tenantId: string,
    executionId: string,
    mark: ExecutionAnomalyMark,
  ): Promise<boolean> {
    const _id = idOf(tenantId, executionId);
    const written = await this.#history.updateOne(
      { _id, anomalyCodes: { $ne: mark.code } },
      {
        $push: { anomalies: JSON.stringify(mark), anomalyCodes: mark.code },
        $inc: { anomalyCount: 1 },
      },
    );
    if (written.matchedCount > 0) return true;
    // no match: the execution holds the code already (the first mark stays), or is unknown
    return (await this.#history.countDocuments({ _id }, { limit: 1 })) > 0;
  }

  /** Merges one directive by its `steerId` in one transaction (agbossjs/agboss#1529, `history-steers.ts`). */
  recordSteer(tenantId: string, executionId: string, entry: ExecutionSteerEntry): Promise<boolean> {
    return this.connection.inTransaction((scope) =>
      recordedHistorySteer(scope, { _id: idOf(tenantId, executionId), tenantId }, entry),
    );
  }

  async compactPayloadsBefore(cutoff: Date, limit?: number): Promise<number> {
    const bound = limit === undefined ? Number.POSITIVE_INFINITY : Math.floor(limit);
    let compacted = 0;
    let after: Filter<HistoryDocument> | undefined;
    while (compacted < bound) {
      const size = Math.min(COMPACTION_BATCH, bound - compacted);
      const batch = await this.#history
        .find({ $and: [compactableBefore(cutoff), ...(after === undefined ? [] : [after])] })
        .sort({ endedAt: 1, _id: 1 })
        .limit(size)
        .toArray();
      for (const document of batch) compacted += await this.#compacted(document);
      // a short batch is the last; a full one holds `size` >= 1 documents, so it has a last
      if (batch.length < size) break;
      const last = batch[size - 1] as HistoryDocument;
      after = {
        $or: [
          { endedAt: { $gt: last.endedAt } },
          { endedAt: last.endedAt, _id: { $gt: last._id } },
        ],
      };
    }
    return compacted;
  }

  async deleteRunning(tenantId: string, executionId: string): Promise<boolean> {
    const removed = await this.#history.deleteOne({
      _id: idOf(tenantId, executionId),
      status: "running",
    });
    return removed.deletedCount > 0;
  }

  async findByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<ExecutionHistoryRecord | undefined> {
    const [found] = await this.#where({ _id: idOf(tenantId, executionId) });
    return found;
  }

  findAllByExecutionId(executionId: string): Promise<ExecutionHistoryRecord[]> {
    return this.#where({ executionId });
  }

  findAllByTenantIdAndThreadId(
    tenantId: string,
    threadId: string,
  ): Promise<ExecutionHistoryRecord[]> {
    return this.#where({ tenantId, threadId });
  }

  async query(search: ExecutionHistorySearch): Promise<Page<ExecutionHistoryRecord>> {
    const { filter, limit } = searchCommandOf(search);
    const found = await this.#history
      .find(filter)
      .sort({ startedMs: 1, tenantId: 1, executionId: 1 })
      .limit(limit + 1)
      .toArray();
    const items = found.slice(0, limit).map(historyRecordOf);
    if (found.length <= limit) return { items };
    // a page asked for at least one (`searchCommandOf`) and one more was found: it has a last
    const last = found[limit - 1] as HistoryDocument;
    return {
      items,
      // the position of the document's own key, never the record's start text
      nextCursor: historyCursorOf({
        startedMilliseconds: last.startedMs,
        tenantId: last.tenantId,
        executionId: last.executionId,
      }),
    };
  }

  /** Removes the ended records that ended before `cutoff`; how many went (a running row has no end). */
  async deleteExpired(cutoff: Date): Promise<number> {
    const removed = await this.#history.deleteMany({ endedAt: { $ne: null, $lt: cutoff } });
    return removed.deletedCount;
  }

  /**
   * One document's record stripped, only if it is still the revision read and still holds no feedback and
   * no anomaly; 1 when it was, 0 when something wrote it meanwhile (the next sweep looks again).
   */
  async #compacted(document: HistoryDocument): Promise<number> {
    const record = historyRecordOf(document);
    const written = await this.#history.updateOne(
      {
        _id: document._id,
        rev: document.rev,
        feedbackCount: 0,
        anomalyCount: 0,
        payloadCompacted: false,
      },
      {
        $set: { record: recordTextOf(compactedRecordOf(record)), payloadCompacted: true },
        $inc: { rev: 1 },
      },
    );
    return written.modifiedCount;
  }

  /** The records whose document matches `filter`, oldest start first. */
  async #where(filter: Filter<HistoryDocument>): Promise<ExecutionHistoryRecord[]> {
    const found = await this.#history
      .find(filter)
      .sort({ startedMs: 1, tenantId: 1, executionId: 1 })
      .toArray();
    return found.map(historyRecordOf);
  }
}
