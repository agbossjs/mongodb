/**
 * `appendIfRunAbsent` as the client sends it, on a recording fake (no server): the thread's document written first with a
 * change that always lands (`appendChecks`), so two appends at once conflict; then the run's record read by tenant and run;
 * a record found is returned and nothing is inserted.
 */
import { describe, expect, it, vi } from "vitest";
import { Collections } from "../../src/index.js";
import { idOf } from "../../src/stores/keys.js";
import { appendRecordIfRunAbsent } from "../../src/stores/records/record-append-once.js";

vi.mock("../../src/stores/status-log.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/stores/status-log.js")>()),
  appendRecordStatus: vi.fn(),
}));

const SESSION = { id: "session" };
const NOW = new Date("2026-01-05T09:00:00.000Z");

const FOUND = {
  _id: "record-1",
  runId: "run-1",
  tenantId: "default",
  threadId: "thread-1",
  workflow: "w",
  createdAt: NOW,
  task: "",
  replyWith: "",
  status: "running",
  stopReason: "",
  route: [],
  steps: [],
  costUsd: 0,
  promptVersion: "",
  modelVersion: "",
  replayOf: null,
  configVersion: null,
  configHash: null,
};

function recording(found: object | null, threads = 1) {
  const log: unknown[][] = [];
  const collection = (name: string) => ({
    findOne: (...args: unknown[]) => {
      log.push([name, "findOne", ...args]);
      return Promise.resolve(found);
    },
    findOneAndUpdate: (...args: unknown[]) => {
      log.push([name, "findOneAndUpdate", ...args]);
      return Promise.resolve({ value: 7 });
    },
    updateOne: (...args: unknown[]) => {
      log.push([name, "updateOne", ...args]);
      return Promise.resolve({ matchedCount: threads });
    },
    insertOne: (...args: unknown[]) => {
      log.push([name, "insertOne", ...args]);
      return Promise.resolve({});
    },
  });
  const db = { collection };
  const connection = {
    db,
    inTransaction: (work: (transaction: unknown) => unknown) =>
      Promise.resolve(work({ db, session: SESSION })),
  } as never;
  return { connection, log };
}

const NEW_TURN = { ...FOUND, status: "queued" } as never;
const methods = (log: unknown[][]) => log.map((one) => `${String(one[0])}.${String(one[1])}`);

describe("appendRecordIfRunAbsent", () => {
  it("locks the thread's document with an increment, then reads the run by tenant and run, newest first", async () => {
    const { connection, log } = recording(FOUND);

    await appendRecordIfRunAbsent(connection, NEW_TURN, { now: NOW });

    const lock = log.find((one) => one[0] === Collections.Threads);
    expect(lock).toStrictEqual([
      Collections.Threads,
      "updateOne",
      { _id: idOf("default", "thread-1"), isSwept: false },
      { $set: { lastActiveAt: NOW }, $inc: { appendChecks: 1 } },
      { session: SESSION },
    ]);
    expect(log.find((one) => one[1] === "findOne")).toStrictEqual([
      Collections.ExecutionRecords,
      "findOne",
      { tenantId: "default", runId: "run-1" },
      { session: SESSION, sort: { seq: -1 } },
    ]);
  });

  it("a record of the run that is there is returned, isNew false, and nothing is inserted", async () => {
    const { connection, log } = recording(FOUND);

    const result = await appendRecordIfRunAbsent(connection, NEW_TURN, { now: NOW });

    expect(result.isNew).toBe(false);
    expect(result.turn.id).toBe("record-1");
    expect(result.turn.status).toBe("running");
    expect(methods(log)).not.toContain(`${Collections.ExecutionRecords}.insertOne`);
  });

  it("a run with no record is inserted in the session, isNew true", async () => {
    const { connection, log } = recording(null);

    const result = await appendRecordIfRunAbsent(connection, NEW_TURN, { now: NOW });

    expect(result.isNew).toBe(true);
    expect(result.turn.status).toBe("queued");
    const insert = log.find(
      (one) => one[1] === "insertOne" && one[0] === Collections.ExecutionRecords,
    );
    expect(insert?.[3]).toStrictEqual({ session: SESSION });
  });

  it("a turn of no run is inserted without a read of the run", async () => {
    const { connection, log } = recording(FOUND);

    const result = await appendRecordIfRunAbsent(connection, { ...FOUND, runId: null } as never, {
      now: NOW,
    });

    expect(result.isNew).toBe(true);
    expect(methods(log)).not.toContain(`${Collections.ExecutionRecords}.findOne`);
  });

  it("a swept thread takes no record: refused, naming how it is restarted, and nothing is read or inserted", async () => {
    const { connection, log } = recording(null, 0);

    await expect(appendRecordIfRunAbsent(connection, NEW_TURN, { now: NOW })).rejects.toThrow(
      "the thread was swept: its owner restarts it by creating it again",
    );
    expect(methods(log)).not.toContain(`${Collections.ExecutionRecords}.findOne`);
    expect(methods(log)).not.toContain(`${Collections.ExecutionRecords}.insertOne`);
  });
});
