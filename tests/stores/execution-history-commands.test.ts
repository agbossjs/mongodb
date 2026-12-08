/**
 * agbossjs/agboss#1030, #865 on a recording fake (no server): the commands the history store sends —
 * one save that keeps the document's own feedback, anomalies and first start; one conditional `$push`
 * per feedback and per anomaly code; the keyset filter and sort of a search; the compaction's
 * compare-and-set; the running header's delete.
 */
import { ExecutionHistoryStatus, type ExecutionHistoryRecord } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { MongoExecutionHistoryRepository } from "../../src/index.js";
import { searchCommandOf } from "../../src/stores/history/history-search.js";
import {
  historyRecordOf,
  recordTextOf,
  savePipelineOf,
} from "../../src/stores/history/history-documents.js";
import { idOf } from "../../src/stores/keys.js";
import historyJson from "./history-record.json" with { type: "json" };

const START = "2026-01-05T09:00:00.000Z";
const RECORD: ExecutionHistoryRecord = {
  ...historyJson,
  feedback: [],
  anomalies: [],
  retrievals: [],
} as never;
const ID = idOf(RECORD.tenantId, RECORD.executionId);

/** A repository on a fake collection that logs every command and answers with `results`. */
function recording(results: { updated?: object; found?: object[]; count?: number } = {}) {
  const log: unknown[][] = [];
  const cursor = {
    sort: (sort: unknown) => {
      log.push(["sort", sort]);
      return cursor;
    },
    limit: (limit: unknown) => {
      log.push(["limit", limit]);
      return cursor;
    },
    toArray: () => Promise.resolve(results.found ?? []),
  };
  const collection = {
    updateOne: (...args: unknown[]) => {
      log.push(["updateOne", ...args]);
      return Promise.resolve(results.updated ?? { matchedCount: 1, modifiedCount: 1 });
    },
    findOne: () => Promise.resolve(null),
    countDocuments: (...args: unknown[]) => {
      log.push(["countDocuments", ...args]);
      return Promise.resolve(results.count ?? 0);
    },
    deleteOne: (...args: unknown[]) => {
      log.push(["deleteOne", ...args]);
      return Promise.resolve({ deletedCount: 1 });
    },
    deleteMany: (...args: unknown[]) => {
      log.push(["deleteMany", ...args]);
      return Promise.resolve({ deletedCount: 3 });
    },
    find: (...args: unknown[]) => {
      log.push(["find", ...args]);
      return cursor;
    },
  };
  const db = { collection: () => collection };
  const connection = {
    db,
    ping: () => Promise.resolve(),
    // the erased check and the write run in one transaction (#1471): the fake runs the work at once
    inTransaction: (work: (transaction: unknown) => Promise<unknown>) =>
      work({ db, session: { id: "session" } }),
  };
  return { history: new MongoExecutionHistoryRepository(connection as never), log };
}

describe("the history store's commands", () => {
  it("save is one pipeline update with upsert that keeps the document's own feedback, anomalies and first start", async () => {
    const { history, log } = recording();
    await history.save({
      ...RECORD,
      feedback: [{ recordedAt: START, score: 1, kind: "k", tags: [] }],
      anomalies: [{ code: "slow", markedAt: START }],
    });
    // the erased check (the tree's fence written, then read) and the write are one transaction,
    // and the write guard's updates, one per actor the record names (agbossjs/agboss#1471)
    expect(log).toHaveLength(5);
    expect(log[0]?.[0]).toBe("updateOne");
    const [name, filter, pipeline, options] = log[4] as [string, object, object[], object];
    expect(name).toBe("updateOne");
    expect(filter).toEqual({ _id: ID });
    expect(options).toEqual({ upsert: true, session: { id: "session" } });
    const set = (pipeline[0] as { $set: Record<string, unknown> }).$set;
    expect(set.feedback).toEqual({
      $ifNull: [
        "$feedback",
        { $literal: [JSON.stringify({ recordedAt: START, score: 1, kind: "k", tags: [] })] },
      ],
    });
    expect(set.anomalyCodes).toEqual({ $ifNull: ["$anomalyCodes", { $literal: ["slow"] }] });
    expect(set.startedMs).toEqual({ $ifNull: ["$startedMs", Date.parse(RECORD.startedAt)] });
    expect(set.startedAt).toEqual({ $ifNull: ["$startedAt", new Date(RECORD.startedAt)] });
    expect(set.rev).toEqual({ $add: [{ $ifNull: ["$rev", 0] }, 1] });
    expect(pipeline[1]).toEqual({
      $set: { feedbackCount: { $size: "$feedback" }, anomalyCount: { $size: "$anomalies" } },
    });
  });

  it("save keeps a text beginning with a dollar a literal, never a field path", () => {
    const set = (
      savePipelineOf({ ...RECORD, threadId: "$thread" })[0] as { $set: Record<string, unknown> }
    ).$set;
    expect(set.threadId).toEqual({ $literal: "$thread" });
    expect(set.record).toEqual({ $literal: recordTextOf({ ...RECORD, threadId: "$thread" }) });
  });

  it("save refuses a start that is no instant before any command", async () => {
    const { history, log } = recording();
    await expect(history.save({ ...RECORD, startedAt: "yesterday" })).rejects.toThrow(RangeError);
    expect(log).toEqual([]);
  });

  it("appendFeedback is one conditional push; false when no document matched", async () => {
    const entry = { recordedAt: START, score: 1, kind: "k", tags: [], comment: "a\u0000b $x" };
    const hit = recording();
    expect(await hit.history.appendFeedback("acme", "run-1", entry)).toBe(true);
    expect(hit.log).toEqual([
      [
        "updateOne",
        { _id: idOf("acme", "run-1") },
        { $push: { feedback: JSON.stringify(entry) }, $inc: { feedbackCount: 1 } },
      ],
    ]);
    const miss = recording({ updated: { matchedCount: 0, modifiedCount: 0 } });
    expect(await miss.history.appendFeedback("acme", "nobody", entry)).toBe(false);
    expect(miss.log).toHaveLength(1);
  });

  it("markAnomaly adds one mark per code; a held code is true, an unknown execution false", async () => {
    const mark = { code: "slow", markedAt: START };
    const first = recording();
    expect(await first.history.markAnomaly("acme", "run-1", mark)).toBe(true);
    expect(first.log).toEqual([
      [
        "updateOne",
        { _id: idOf("acme", "run-1"), anomalyCodes: { $ne: "slow" } },
        {
          $push: { anomalies: JSON.stringify(mark), anomalyCodes: "slow" },
          $inc: { anomalyCount: 1 },
        },
      ],
    ]);
    const held = recording({ updated: { matchedCount: 0 }, count: 1 });
    expect(await held.history.markAnomaly("acme", "run-1", mark)).toBe(true);
    expect(held.log[1]).toEqual(["countDocuments", { _id: idOf("acme", "run-1") }, { limit: 1 }]);
    const unknown = recording({ updated: { matchedCount: 0 }, count: 0 });
    expect(await unknown.history.markAnomaly("acme", "nobody", mark)).toBe(false);
  });

  it("deleteRunning removes a running header only; the sweep removes ended documents by cutoff", async () => {
    const { history, log } = recording();
    expect(await history.deleteRunning("acme", "run-1")).toBe(true);
    expect(await history.deleteExpired(new Date(START))).toBe(3);
    expect(log).toEqual([
      ["deleteOne", { _id: idOf("acme", "run-1"), status: "running" }],
      ["deleteMany", { endedAt: { $ne: null, $lt: new Date(START) } }],
    ]);
  });

  it("a search's filter names only what the search asks, and the keyset follows the cursor", () => {
    const base = { from: new Date(START), to: new Date("2026-01-06T00:00:00.000Z") };
    expect(searchCommandOf(base)).toEqual({
      filter: { $and: [{ startedMs: { $gte: base.from.getTime(), $lt: base.to.getTime() } }] },
      limit: 100,
    });
    const full = searchCommandOf({
      ...base,
      tenantId: "acme",
      workflow: "wf",
      routeSignature: "r",
      status: [ExecutionHistoryStatus.Failed],
      hasFeedback: true,
      hasAnomaly: false,
      limit: 5,
    });
    expect(full.limit).toBe(5);
    expect(full.filter).toEqual({
      $and: [
        { startedMs: { $gte: base.from.getTime(), $lt: base.to.getTime() } },
        { tenantId: "acme" },
        { workflow: "wf" },
        { route: "r" },
        { status: { $in: ["failed"] } },
        { feedbackCount: { $gt: 0 } },
        { anomalyCount: 0 },
      ],
    });
    expect(() => searchCommandOf({ ...base, cursor: "x" })).toThrow(RangeError);
    expect(() => searchCommandOf({ ...base, limit: 0 })).toThrow(RangeError);
  });

  it("query reads one more than the page, in the index's order, and the cursor is the document's own key", async () => {
    const doc = (executionId: string, startedMs: number) => ({
      _id: idOf("acme", executionId),
      tenantId: "acme",
      executionId,
      startedMs,
      record: recordTextOf({ ...RECORD, executionId }),
      feedback: [],
      anomalies: [],
    });
    const { history, log } = recording({ found: [doc("a", 1), doc("b", 2), doc("c", 3)] });
    const page = await history.query({
      from: new Date(START),
      to: new Date("2026-01-06T00:00:00.000Z"),
      limit: 2,
    });
    expect(page.items.map((item) => item.executionId)).toEqual(["a", "b"]);
    expect(log.filter(([name]) => name === "sort")).toEqual([
      ["sort", { startedMs: 1, tenantId: 1, executionId: 1 }],
    ]);
    expect(log.filter(([name]) => name === "limit")).toEqual([["limit", 3]]);
    const next = await history.query({
      from: new Date(START),
      to: new Date("2026-01-06T00:00:00.000Z"),
      limit: 2,
      ...(page.nextCursor === undefined ? {} : { cursor: page.nextCursor }),
    });
    expect(next.items).toHaveLength(2);
    const finds = log.filter(([name]) => name === "find");
    expect(JSON.stringify(finds.at(-1))).toContain(
      '{"startedMs":2,"tenantId":"acme","executionId":{"$gt":"b"}}',
    );
  });

  it("a compaction rewrites a document only under the revision and the empty counts it read", async () => {
    const found = {
      _id: ID,
      tenantId: RECORD.tenantId,
      executionId: RECORD.executionId,
      endedAt: new Date(START),
      rev: 7,
      record: recordTextOf(RECORD),
      feedback: [],
      anomalies: [],
    };
    const { history, log } = recording({ found: [found] });
    expect(await history.compactPayloadsBefore(new Date("2026-02-01T00:00:00.000Z"))).toBe(1);
    const update = log.find(([name]) => name === "updateOne") as [string, object, object];
    expect(update[1]).toEqual({
      _id: ID,
      rev: 7,
      feedbackCount: 0,
      anomalyCount: 0,
      payloadCompacted: false,
    });
    expect(update[2]).toMatchObject({ $set: { payloadCompacted: true }, $inc: { rev: 1 } });
    const text = (update[2] as { $set: { record: string } }).$set.record;
    expect(JSON.parse(text)).toMatchObject({ payloadCompacted: true, input: null });
    expect(JSON.parse(text)).toMatchObject({ feedback: [], anomalies: [] });
    const find = log.find(([name]) => name === "find") as [string, { $and: object[] }];
    expect(find[1].$and[0]).toMatchObject({
      status: { $in: ["finished", "failed", "stopped", "cancelled"] },
      payloadCompacted: false,
      feedbackCount: 0,
      anomalyCount: 0,
    });
  });

  it("a compaction with a limit asks for at most that many, and for none at 0 or below", async () => {
    const cutoff = new Date("2026-02-01T00:00:00.000Z");
    const bounded = recording();
    await bounded.history.compactPayloadsBefore(cutoff, 5);
    expect(bounded.log.filter(([name]) => name === "limit")).toEqual([["limit", 5]]);
    for (const limit of [0, -2]) {
      const none = recording();
      expect(await none.history.compactPayloadsBefore(cutoff, limit)).toBe(0);
      expect(none.log).toEqual([]);
    }
    const unbounded = recording();
    await unbounded.history.compactPayloadsBefore(cutoff);
    expect(unbounded.log.filter(([name]) => name === "limit")).toEqual([["limit", 200]]);
  });

  it("a compaction that lost the race to a write counts nothing", async () => {
    const found = {
      _id: ID,
      endedAt: new Date(START),
      rev: 1,
      record: recordTextOf(RECORD),
      feedback: [],
      anomalies: [],
    };
    const { history } = recording({ found: [found], updated: { modifiedCount: 0 } });
    expect(await history.compactPayloadsBefore(new Date("2026-02-01T00:00:00.000Z"))).toBe(0);
  });
});

describe("a history document read back", () => {
  it("merges the feedback and anomaly texts beside the record into it", () => {
    const entry = { recordedAt: START, score: 2, kind: "k", tags: ["t"] };
    const record = historyRecordOf({
      executionId: RECORD.executionId,
      record: recordTextOf(RECORD),
      feedback: [JSON.stringify(entry)],
      anomalies: [JSON.stringify({ code: "c", markedAt: START })],
    });
    expect(record.feedback).toEqual([entry]);
    expect(record.anomalies).toEqual([{ code: "c", markedAt: START }]);
  });

  it("refuses a feedback text that is no JSON, naming the execution and never the text", () => {
    expect(() =>
      historyRecordOf({
        executionId: "run-1",
        record: recordTextOf(RECORD),
        feedback: ["{not json SECRET"],
        anomalies: [],
      }),
    ).toThrow(expect.objectContaining({ code: "store.unreadable-record" }));
  });
});
