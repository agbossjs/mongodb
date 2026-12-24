/**
 * `pruneThreadTurns` (agbossjs/agboss#1661, #1689) as the client sends it, on a recording fake (no server): the filter, the
 * order, the projection and the session of every command, and the commands that are not sent — a record of no run asks for no
 * other record of it, a thread left empty keeps no status row to look for.
 */
import { describe, expect, it, vi } from "vitest";
import { Collections } from "../../src/index.js";
import { pruneThread } from "../../src/stores/records/record-prune.js";
import { trimmedStatus } from "../../src/stores/status-trim.js";

const SESSION = { id: "session" };
const THREAD = { tenantId: "default", threadId: "thread-1" };
const NOW = new Date("2026-01-05T09:00:00.000Z");
const ENDED = ["answered", "failed", "cancelled", "stopped", "guarded"];
const NOTHING_NAMED = { compactions: [], isPinned: undefined };

type Call = readonly [collection: string, method: string, ...args: unknown[]];

/** What each read answers: the lists of the records' `find`s in the order asked, the `findOne`s by collection. */
interface Script {
  readonly finds?: readonly (readonly object[])[];
  readonly summary?: object | null;
  readonly status?: object | null;
  /** How many records of the run stay after the delete. */
  readonly staying?: number;
}

function recording(script: Script = {}) {
  const calls: Call[] = [];
  const finds = [...(script.finds ?? [])];
  const ones: Readonly<Record<string, object | null | undefined>> = {
    [Collections.ExecutionSummaries]: script.summary,
    [Collections.ThreadStatusTransitions]: script.status,
  };
  const collection = (name: string) => {
    const kept =
      (method: string, answer: unknown) =>
      (...args: unknown[]) => {
        calls.push([name, method, ...args]);
        return Promise.resolve(answer);
      };
    return {
      find: (...args: unknown[]) => {
        // the whole chain is one entry: a step left out, or its argument changed, is another entry
        const chain: unknown[] = [...args];
        calls.push([name, "find", chain]);
        const cursor = {
          sort: (by: unknown) => (chain.push(["sort", by]), cursor),
          skip: (by: unknown) => (chain.push(["skip", by]), cursor),
          limit: (by: unknown) => (chain.push(["limit", by]), cursor),
          toArray: () => Promise.resolve(finds.shift() ?? []),
        };
        return cursor;
      },
      findOne: kept("findOne", ones[name] ?? null),
      deleteOne: kept("deleteOne", { deletedCount: 1 }),
      deleteMany: kept("deleteMany", { deletedCount: 3 }),
      countDocuments: kept("countDocuments", script.staying ?? 0),
    };
  };
  const db = { collection } as never;
  const connection = {
    db,
    inTransaction: (work: (transaction: unknown) => unknown) =>
      Promise.resolve(work({ db, session: SESSION })),
  } as never;
  const of = (name: string, method: string) =>
    calls.filter((call) => call[0] === name && call[1] === method).map((call) => call.slice(2));
  return { connection, db, calls, of };
}

describe("pruneThread", () => {
  it("reads the window's edge, the due records and the oldest one kept by seq, each with its own projection", async () => {
    const { connection, of } = recording({
      finds: [
        [{ seq: 7 }],
        [
          { _id: "a", seq: 6, runId: "run-a" },
          { _id: "b", seq: 7, runId: "run-b" },
        ],
        [{ createdAt: NOW }],
      ],
    });

    expect(await pruneThread(connection, THREAD, 5, NOTHING_NAMED)).toBe(2);

    expect(of(Collections.ExecutionRecords, "find")).toStrictEqual([
      [[THREAD, { projection: { seq: 1 } }, ["sort", { seq: -1 }], ["skip", 5], ["limit", 1]]],
      [
        [
          { ...THREAD, seq: { $lte: 7 }, status: { $in: ENDED } },
          { projection: { seq: 1, runId: 1 } },
          ["sort", { seq: 1 }],
        ],
      ],
      [[THREAD, { projection: { createdAt: 1 } }, ["sort", { seq: 1 }], ["limit", 1]]],
    ]);
  });

  it("removes a record while it is still ended, and its run's answers once no other record of the run stays, in one session", async () => {
    const { connection, of } = recording({
      finds: [[{ seq: 7 }], [{ _id: "a", seq: 6, runId: "run-a" }]],
    });

    await pruneThread(connection, THREAD, 5, NOTHING_NAMED);

    expect(of(Collections.ExecutionRecords, "deleteOne")).toStrictEqual([
      [{ _id: "a", status: { $in: ENDED } }, { session: SESSION }],
    ]);
    expect(of(Collections.ExecutionRecords, "countDocuments")).toStrictEqual([
      [
        { tenantId: "default", runId: "run-a" },
        { session: SESSION, limit: 1 },
      ],
    ]);
    expect(of(Collections.PauseAnswers, "deleteMany")).toStrictEqual([
      [{ tenantId: "default", rootExecutionId: "run-a" }, { session: SESSION }],
    ]);
  });

  it("keeps the answers of a run another record of which stays", async () => {
    const { connection, of } = recording({
      finds: [[{ seq: 7 }], [{ _id: "a", seq: 6, runId: "run-a" }]],
      staying: 1,
    });

    expect(await pruneThread(connection, THREAD, 5, NOTHING_NAMED)).toBe(1);

    expect(of(Collections.PauseAnswers, "deleteMany")).toStrictEqual([]);
  });

  it("a record of no run goes, with no question to the pin and no look for a run's answers", async () => {
    const { connection, of } = recording({
      finds: [[{ seq: 7 }], [{ _id: "a", seq: 6, runId: null }]],
    });
    const isPinned = vi.fn(() => Promise.resolve(true));

    expect(await pruneThread(connection, THREAD, 5, { compactions: [], isPinned })).toBe(1);

    expect(isPinned).not.toHaveBeenCalled();
    expect(of(Collections.ExecutionRecords, "deleteOne")).toHaveLength(1);
    expect(of(Collections.ExecutionRecords, "countDocuments")).toStrictEqual([]);
    expect(of(Collections.PauseAnswers, "deleteMany")).toStrictEqual([]);
  });

  it("a thread left with no record has no history to cut: the statuses are not read", async () => {
    const { connection, calls } = recording({ finds: [[], [], []] });

    expect(await pruneThread(connection, THREAD, 5, NOTHING_NAMED)).toBe(0);

    expect(calls.filter(([name]) => name === Collections.ThreadStatusTransitions)).toStrictEqual(
      [],
    );
  });

  it("a compaction holds the window back to the newest record its summaries cover, 0 when it covers none", async () => {
    const covered = recording({ finds: [[{ seq: 7 }]], summary: { toSeq: 4 } });
    await pruneThread(covered.connection, THREAD, 5, { ...NOTHING_NAMED, compactions: ["notes"] });

    expect(covered.of(Collections.ExecutionSummaries, "findOne")).toStrictEqual([
      [
        { ...THREAD, memory: "notes", toSeq: { $ne: null } },
        { sort: { toSeq: -1 }, projection: { toSeq: 1 } },
      ],
    ]);
    expect(covered.of(Collections.ExecutionRecords, "find")[1]).toMatchObject([
      [{ seq: { $lte: 4 } }, {}, ["sort", { seq: 1 }]],
    ]);

    const none = recording({ finds: [[{ seq: 7 }]] });
    await pruneThread(none.connection, THREAD, 5, { ...NOTHING_NAMED, compactions: ["notes"] });
    expect(none.of(Collections.ExecutionRecords, "find")[1]).toMatchObject([
      [{ seq: { $lte: 0 } }, {}, ["sort", { seq: 1 }]],
    ]);
  });

  it.each([0, -1, 1.5, Number.NaN])(
    "a window of %j is a RangeError before anything is read",
    async (keepLatest) => {
      const { connection, calls } = recording();

      await expect(pruneThread(connection, THREAD, keepLatest, NOTHING_NAMED)).rejects.toThrow(
        new RangeError("keepLatest is a whole number from 1"),
      );
      expect(calls).toStrictEqual([]);
    },
  );
});

describe("trimmedStatus", () => {
  it("keeps the last transition from before the instant and removes those below it, both in the session", async () => {
    const { db, calls } = recording({ status: { seq: 4 } });

    expect(await trimmedStatus(db, THREAD, NOW, SESSION as never)).toBe(3);

    expect(calls).toStrictEqual([
      [
        Collections.ThreadStatusTransitions,
        "findOne",
        { ...THREAD, at: { $lt: NOW } },
        { session: SESSION, sort: { seq: -1 }, projection: { seq: 1 } },
      ],
      [
        Collections.ThreadStatusTransitions,
        "deleteMany",
        { ...THREAD, seq: { $lt: 4 } },
        { session: SESSION },
      ],
    ]);
  });

  it("with no transition from before the instant removes nothing", async () => {
    const { db, calls } = recording();

    expect(await trimmedStatus(db, THREAD, NOW, SESSION as never)).toBe(0);
    expect(calls).toHaveLength(1);
  });
});
