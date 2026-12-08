import { ExecutionHistoryStatus, type ExecutionHistoryRecord } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { Collections, MongoExecutionHistoryRepository } from "../../src/index.js";
import { testDatabase } from "../support/database.js";
import { connectionTo } from "../support/stores.js";
import historyJson from "./history-record.json" with { type: "json" };

/**
 * The races of agbossjs/agboss#1030 and #865 on a real MongoDB: a feedback entry or an anomaly mark is
 * never lost to the save that finishes the execution or to a payload compaction, in either order; one
 * mark per code; an unknown execution gets no document; the keyset, the filters and the compaction's
 * candidates are each served by an index (the plan has an index scan and no sort stage); text is kept
 * as given. (Needs the replica set of `npm test`: pending until the Docker stage.)
 */
const database = testDatabase();
const historyOn = () => new MongoExecutionHistoryRepository(connectionTo(database.url()));

const START = "2026-01-05T09:00:00.000Z";
const END = "2026-01-05T09:00:05.000Z";
const LATER = new Date("2026-02-01T00:00:00.000Z");
const DAY = {
  from: new Date("2026-01-05T00:00:00.000Z"),
  to: new Date("2026-01-06T00:00:00.000Z"),
};

const recordOf = (
  executionId: string,
  status = ExecutionHistoryStatus.Finished,
  tenantId = "races",
  startedAt = START,
): ExecutionHistoryRecord => {
  const rest: Record<string, unknown> = { ...historyJson };
  Reflect.deleteProperty(rest, "endedAt");
  return {
    ...rest,
    executionId,
    rootExecutionId: executionId,
    tenantId,
    status,
    startedAt,
    ...(status === ExecutionHistoryStatus.Running ? {} : { endedAt: END }),
    feedback: [],
    anomalies: [],
    retrievals: [],
  } as never;
};

const entry = (comment: string) => ({
  recordedAt: START,
  score: 1,
  kind: "thumbs",
  tags: [],
  comment,
});

describe("history feedback and anomaly marks across saves and compactions", () => {
  it("feedback appended while running survives the save that finishes it, and the first start stays", async () => {
    const history = historyOn();
    await history.save(recordOf("run-then-finish", ExecutionHistoryStatus.Running));
    expect(await history.appendFeedback("races", "run-then-finish", entry("kept"))).toBe(true);

    await history.save(
      recordOf(
        "run-then-finish",
        ExecutionHistoryStatus.Finished,
        "races",
        "2026-01-05T10:00:00.000Z",
      ),
    );

    const found = await history.findByTenantIdAndExecutionId("races", "run-then-finish");
    expect(found?.feedback).toEqual([entry("kept")]);
    expect(found?.status).toBe(ExecutionHistoryStatus.Finished);
    const page = await history.query({ ...DAY, tenantId: "races", limit: 50 });
    expect(page.items.some((item) => item.executionId === "run-then-finish")).toBe(true);
    // the keyset position is the first start: a query from the second start's hour does not find it
    expect(
      (
        await history.query({
          from: new Date("2026-01-05T09:30:00.000Z"),
          to: DAY.to,
          tenantId: "races",
        })
      ).items.map((i) => i.executionId),
    ).not.toContain("run-then-finish");
  });

  it("an unknown execution: false and no document; any text is kept as given", async () => {
    const history = historyOn();
    expect(await history.appendFeedback("races", "nobody", entry("x"))).toBe(false);
    expect(await history.markAnomaly("races", "nobody", { code: "c", markedAt: START })).toBe(
      false,
    );
    expect(await history.findByTenantIdAndExecutionId("races", "nobody")).toBeUndefined();

    await history.save(recordOf("text"));
    const odd = entry('a\u0000b \u{1F600} $set {"$x":1}');
    await history.appendFeedback("races", "text", odd);
    expect((await history.findByTenantIdAndExecutionId("races", "text"))?.feedback).toEqual([odd]);
  });

  it("concurrent appends of two instances both land; a mark of one code is kept once", async () => {
    const [one, two] = [historyOn(), historyOn()];
    await one.save(recordOf("concurrent"));
    await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        (index % 2 === 0 ? one : two).appendFeedback("races", "concurrent", entry(String(index))),
      ),
    );
    await Promise.all([
      one.markAnomaly("races", "concurrent", { code: "slow", markedAt: START }),
      two.markAnomaly("races", "concurrent", { code: "slow", markedAt: END }),
    ]);

    const found = await one.findByTenantIdAndExecutionId("races", "concurrent");
    expect(found?.feedback).toHaveLength(10);
    expect(found?.anomalies).toHaveLength(1);
  });

  it("feedback appended during a stream of saves is never lost (both orders, many rounds)", async () => {
    const [saver, giver] = [historyOn(), historyOn()];
    for (let round = 0; round < 20; round += 1) {
      const id = `interleaved-${String(round)}`;
      await saver.save(recordOf(id, ExecutionHistoryStatus.Running));
      await Promise.all([
        saver.save(recordOf(id)),
        giver.appendFeedback("races", id, entry(`r${String(round)}`)),
        saver.save(recordOf(id)),
      ]);
      expect((await saver.findByTenantIdAndExecutionId("races", id))?.feedback).toHaveLength(1);
    }
  });

  it("compaction strips a plain ended record and leaves feedback, anomalies and running documents", async () => {
    const history = historyOn();
    await history.save(recordOf("plain"));
    await history.save(recordOf("with-feedback"));
    await history.save(recordOf("with-anomaly"));
    await history.save(recordOf("running", ExecutionHistoryStatus.Running));
    await history.appendFeedback("races", "with-feedback", entry("f"));
    await history.markAnomaly("races", "with-anomaly", { code: "c", markedAt: START });

    expect(await history.compactPayloadsBefore(LATER)).toBeGreaterThanOrEqual(1);

    const plain = await history.findByTenantIdAndExecutionId("races", "plain");
    expect(plain?.payloadCompacted).toBe(true);
    expect(plain?.input).toBeNull();
    for (const id of ["with-feedback", "with-anomaly", "running"])
      expect((await history.findByTenantIdAndExecutionId("races", id))?.payloadCompacted).toBe(
        undefined,
      );
    expect(await history.compactPayloadsBefore(LATER)).toBe(0);
  });

  it("compaction with a limit strips at most that many, nothing at 0 or below, the rest on the next look", async () => {
    const history = historyOn();
    // ended in 2025: no other test's document is before this cutoff
    const cutoff = new Date("2025-04-01T00:00:00.000Z");
    const ids = ["limit-1", "limit-2", "limit-3"];
    for (const [index, id] of ids.entries())
      await history.save({
        ...recordOf(id, ExecutionHistoryStatus.Finished, "limited"),
        startedAt: `2025-03-01T09:00:0${String(index)}.000Z`,
        endedAt: `2025-03-01T09:00:0${String(index + 1)}.000Z`,
      });
    const compactedOf = async (): Promise<number> => {
      const found = await Promise.all(
        ids.map((id) => history.findByTenantIdAndExecutionId("limited", id)),
      );
      return found.filter((one) => one?.payloadCompacted === true).length;
    };

    expect(await history.compactPayloadsBefore(cutoff, 0)).toBe(0);
    expect(await history.compactPayloadsBefore(cutoff, -2)).toBe(0);
    expect(await compactedOf()).toBe(0);
    expect(await history.compactPayloadsBefore(cutoff, 2)).toBe(2);
    expect(await compactedOf()).toBe(2);
    expect(await history.compactPayloadsBefore(cutoff, 2)).toBe(1);
    expect(await compactedOf()).toBe(3);
    expect(await history.compactPayloadsBefore(cutoff, 2)).toBe(0);
  });

  it("feedback given after a compaction is added to the compacted record, never lost", async () => {
    const history = historyOn();
    await history.save(recordOf("after-compaction"));
    await history.compactPayloadsBefore(LATER);
    await history.appendFeedback("races", "after-compaction", entry("late"));

    const found = await history.findByTenantIdAndExecutionId("races", "after-compaction");
    expect(found?.payloadCompacted).toBe(true);
    expect(found?.feedback).toEqual([entry("late")]);
  });

  it("a compaction racing feedback never strips a record that has it (both orders, many rounds)", async () => {
    const [compactor, giver] = [historyOn(), historyOn()];
    for (let round = 0; round < 20; round += 1) {
      const id = `race-compaction-${String(round)}`;
      await compactor.save(recordOf(id));
      await Promise.all([
        compactor.compactPayloadsBefore(LATER),
        giver.appendFeedback("races", id, entry("raced")),
      ]);
      const found = await compactor.findByTenantIdAndExecutionId("races", id);
      expect(found?.feedback).toEqual([entry("raced")]);
    }
  });

  it("deleteRunning removes only a running header", async () => {
    const history = historyOn();
    await history.save(recordOf("header", ExecutionHistoryStatus.Running));
    await history.save(recordOf("done"));
    expect(await history.deleteRunning("races", "header")).toBe(true);
    expect(await history.deleteRunning("races", "done")).toBe(false);
    expect(await history.findByTenantIdAndExecutionId("races", "done")).toBeDefined();
  });
});

describe("agbossjs/agboss#1030 AC2: a search is an index scan, never a sort in memory", () => {
  it("each filtered keyset plan has an index scan and no sort stage", async () => {
    const history = historyOn();
    const connection = connectionTo(database.url());
    await history.save(recordOf("planned"));
    const collection = connection.db.collection(Collections.ExecutionHistory);
    const filters = [
      { startedMs: { $gte: 0 } },
      { tenantId: "races", startedMs: { $gte: 0 } },
      { workflow: "desk-workflow", startedMs: { $gte: 0 } },
      { route: "r", startedMs: { $gte: 0 } },
      { status: { $in: ["finished"] }, startedMs: { $gte: 0 } },
      { feedbackCount: { $gt: 0 }, startedMs: { $gte: 0 } },
      { anomalyCount: { $gt: 0 }, startedMs: { $gte: 0 } },
    ];
    for (const filter of filters) {
      const explained = (await collection
        .find(filter)
        .sort({ startedMs: 1, tenantId: 1, executionId: 1 })
        .limit(11)
        .explain("queryPlanner")) as { queryPlanner: { winningPlan: unknown } };
      // the plan the server runs: the plans it rejected may sort, they are never run
      const plan = JSON.stringify(explained.queryPlanner.winningPlan);
      expect(plan).toContain("IXSCAN");
      expect(plan).not.toContain("COLLSCAN");
      expect(plan).not.toContain('"stage":"SORT"');
    }
  });
});
