/**
 * agbossjs/agboss#1303c: a look at one workflow ends when it removed a hundred threads or read a thousand, and says where it
 * stopped (the next look goes on from there); a thread made with no owner is on no owner's record, and a pause answer
 * kept as not taken names its actors.
 */
import { describe, expect, it } from "vitest";
import { Collections } from "../../src/index.js";
import { createThread } from "../../src/stores/records/record-threads.js";
import { markPauseAnswerNotTaken } from "../../src/stores/records/record-writes.js";
import {
  deleteIdleThreads,
  type IdleResume,
  type IdleThread,
} from "../../src/stores/records/record-idle.js";
import { answerOf } from "../support/pause-answers.js";
import { recordingDb } from "../support/recording-db.js";

const CUTOFF = new Date("2026-01-05T09:00:00.000Z");
const ACTIVE = new Date("2026-01-05T08:00:00.000Z");

/** `count` idle threads, numbered from `from`, as a page of the look reads them. */
const page = (from: number, count: number): IdleThread[] =>
  Array.from({ length: count }, (_, index) => ({
    tenantId: "default",
    threadId: `t-${String(from + index)}`,
    lastActiveAt: ACTIVE,
  }));

/** A database of `pages` of idle threads, each thread with one run. */
const world = (pages: readonly IdleThread[][]) =>
  recordingDb({
    [`${Collections.Threads}.find`]: [...pages],
    [`${Collections.ExecutionRecords}.distinct`]: Array.from({ length: 2000 }, () => ["run-1"]),
  });

const lookedAt = async (pages: readonly IdleThread[][], isEnded: boolean) => {
  const db = world(pages);
  const resumeAt: IdleResume = new Map();
  const removed = await deleteIdleThreads(
    db.connection as never,
    new Map([["flow", CUTOFF]]),
    () => Promise.resolve(isEnded),
    resumeAt,
  );
  return { removed, resumeAt, pagesRead: db.of(Collections.Threads, "find").length };
};

describe("a look at one workflow's idle threads", () => {
  it("ends at a hundred threads removed, and the next look goes on after the hundredth", async () => {
    const pages = [page(0, 100), page(100, 100)];

    const look = await lookedAt(pages, true);

    expect(look.removed).toBe(100);
    expect(look.pagesRead).toBe(1);
    expect(look.resumeAt.get("flow")).toStrictEqual(pages[0]?.[99]);
  });

  it("ends at a thousand threads read, however few it removed, and the next look goes on after the last read", async () => {
    const pages = Array.from({ length: 12 }, (_, index) => page(index * 100, 100));

    const look = await lookedAt(pages, false);

    expect(look.removed).toBe(0);
    expect(look.pagesRead).toBe(10);
    expect(look.resumeAt.get("flow")).toStrictEqual(pages[9]?.[99]);
  });

  it("starts over from the first thread once it has read the last page", async () => {
    const look = await lookedAt([page(0, 100), page(100, 7)], false);

    expect(look.pagesRead).toBe(2);
    expect(look.resumeAt.has("flow")).toBe(false);
  });
});

describe("a thread", () => {
  it("made with no owner is on no owner's record", async () => {
    const db = recordingDb();

    await createThread(db.db as never, { tenantId: "default", workflow: "flow" }, "t-1", CUTOFF);

    expect(db.calls.map((call) => call.collection)).toStrictEqual([Collections.Threads]);
    expect(db.of(Collections.Threads, "insertOne")[0]?.args[0]).toMatchObject({ owner: null });
  });
});

describe("a pause answer kept as not taken", () => {
  it("is indexed by the actors it names", async () => {
    const db = recordingDb({ [`${Collections.Sequences}.findOneAndUpdate`]: [{ value: 1 }] });

    await markPauseAnswerNotTaken(
      db.connection as never,
      "default",
      "root",
      answerOf("manager-17"),
    );

    const update = db.of(Collections.PauseAnswers, "updateOne")[0]?.args[1] as {
      $set: { actorIds: string[] };
    };
    expect(update.$set.actorIds).toStrictEqual(
      expect.arrayContaining(["manager-17", "manager-18"]),
    );
  });
});
