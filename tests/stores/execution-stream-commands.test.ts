/**
 * The execution stream's append as the client sends it, on a recording fake (no server): the erased check first, the head read in
 * the transaction, the events inserted from the sequence after it with their JSON text, the ring buffer trimmed, the head written.
 */
import { describe, expect, it } from "vitest";
import { Collections } from "../../src/index.js";
import { idOf } from "../../src/stores/keys.js";
import { appendedBatch } from "../../src/stores/execution-stream/stream-append.js";

const SESSION = { id: "session" };
const TREE = {
  tenantId: "default",
  rootExecutionId: "root-1",
  threadId: "thread-1",
  ownerId: "owner-1",
};
const EVENT = (at: string, text: string) =>
  ({
    at,
    tenantId: "default",
    rootExecutionId: "root-1",
    executionId: "root-1",
    workflow: "w",
    event: { kind: "text-delta", step: "agent", delta: text },
  }) as never;

function recording(head: object | null) {
  const log: unknown[][] = [];
  const collection = (name: string) => ({
    findOne: (...args: unknown[]) => {
      log.push([name, "findOne", ...args]);
      return Promise.resolve(name === Collections.ExecutionStreamHeads ? head : null);
    },
    updateOne: (...args: unknown[]) => {
      log.push([name, "updateOne", ...args]);
      return Promise.resolve({ matchedCount: 1 });
    },
    insertMany: (...args: unknown[]) => {
      log.push([name, "insertMany", ...args]);
      return Promise.resolve({});
    },
    deleteMany: (...args: unknown[]) => {
      log.push([name, "deleteMany", ...args]);
      return Promise.resolve({ deletedCount: 0 });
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

const append = (head: object | null, events: unknown[], max: number, options: object = {}) => {
  const { connection, log } = recording(head);
  const last = appendedBatch(connection, {
    tree: TREE,
    events: events as never,
    max,
    options: { maxEventsPerTree: max, ...options },
  });
  return { last, log };
};

describe("appendedBatch", () => {
  it("a new tree: the events are numbered from 1, kept as JSON text, the head is written with the tree's keys", async () => {
    const { last, log } = append(
      null,
      [EVENT("2026-01-05T09:00:00.000Z", "a"), EVENT("2026-01-05T09:00:01.000Z", "b")],
      10,
    );

    expect(await last).toBe(2);
    const inserted = log.find((one) => one[1] === "insertMany");
    expect(inserted?.[2]).toMatchObject([
      { _id: idOf("default", "root-1", 1), seq: 1, ownerId: "owner-1", parentExecutionId: null },
      { _id: idOf("default", "root-1", 2), seq: 2 },
    ]);
    expect(JSON.parse((inserted?.[2] as { event: string }[])[0]?.event ?? "")).toEqual({
      kind: "text-delta",
      step: "agent",
      delta: "a",
    });
    const head = log
      .filter((one) => one[0] === Collections.ExecutionStreamHeads && one[1] === "updateOne")
      .at(-1);
    expect(head?.[3]).toMatchObject({
      $set: {
        firstSeq: 1,
        lastSeq: 2,
        isTerminal: false,
        updatedAt: Date.parse("2026-01-05T09:00:01.000Z"),
        ownerId: "owner-1",
      },
      $setOnInsert: {
        tenantId: "default",
        rootExecutionId: "root-1",
        threadId: "thread-1",
        expiresAt: null,
      },
    });
    expect(head?.[4]).toStrictEqual({ upsert: true, session: SESSION });
  });

  it("the batch continues the head's sequence and trims the ring buffer to the cap, moving the first sequence up", async () => {
    const stored = { firstSeq: 1, lastSeq: 4, isTerminal: false, updatedAt: 5, ownerId: null };
    const { last, log } = append(
      stored,
      [EVENT("2026-01-05T09:00:00.000Z", "c"), EVENT("2026-01-05T09:00:01.000Z", "d")],
      3,
      {
        isTerminal: true,
        expiresAt: new Date("2026-02-01T00:00:00.000Z"),
      },
    );

    expect(await last).toBe(6);
    const inserted = log.find((one) => one[1] === "insertMany");
    expect((inserted?.[2] as { seq: number }[]).map((one) => one.seq)).toEqual([5, 6]);
    expect(log.find((one) => one[1] === "deleteMany")?.[2]).toStrictEqual({
      tenantId: "default",
      rootExecutionId: "root-1",
      seq: { $lte: 3 },
    });
    const head = log
      .filter((one) => one[0] === Collections.ExecutionStreamHeads && one[1] === "updateOne")
      .at(-1);
    expect(head?.[3]).toMatchObject({
      $set: {
        firstSeq: 4,
        lastSeq: 6,
        isTerminal: true,
        expiresAt: new Date("2026-02-01T00:00:00.000Z"),
        ownerId: "owner-1",
      },
    });
  });

  it("an empty batch of an unwritten tree writes a head at 0 and inserts nothing", async () => {
    const { last, log } = append(null, [], 5);

    expect(await last).toBe(0);
    expect(log.some((one) => one[1] === "insertMany")).toBe(false);
  });

  it("the erased check is written first, in the session: the fence document, before anything of the stream", async () => {
    const { last, log } = append(null, [EVENT("2026-01-05T09:00:00.000Z", "a")], 5);
    await last;

    expect(log[0]?.[0]).toBe(Collections.TreeFences);
    expect(log[0]?.[1]).toBe("updateOne");
  });
});
