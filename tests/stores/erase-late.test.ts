/**
 * agbossjs/agboss#1628 — what an erasure run by a 0.1.3 instance leaves in the collections of 0.1.4, which it does not know:
 * the tree is marked erased, its queued root and its stream stay. The sweep of a 0.1.4 instance finishes that erasure whatever
 * the cutoff and whether or not the tree ended, says how much it found, and finds nothing the second time.
 */
import {
  ExecutionRecordStatus,
  LogLevel,
  type QueuedRootExecution,
  type RootExecutionQueueRepository,
  type SequencedExecutionEvent,
} from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { Db } from "mongodb";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  Collections,
  MongoExecutionStreamRepository,
  MongoRootExecutionQueueRepository,
} from "../../src/index.js";
import { treeIdOf } from "../../src/stores/keys.js";
import { instanceConnection } from "../contracts/mongodb-store.js";
import { TestApplicationContext } from "../support/application-context.js";
import { emptyAll, testDatabase } from "../support/database.js";
import { RecordingLogger } from "../support/recording-logger.js";
import { connectionTo } from "../support/stores.js";

const database = testDatabase();
beforeEach(() => emptyAll(database.url()));

interface Raw {
  _id: string;
  [field: string]: unknown;
}
const collectionOf = (name: string) => connectionTo(database.url()).db.collection<Raw>(name);

const LONG_AGO = new Date(0);
const FAR_AHEAD = new Date("2100-01-01T00:00:00.000Z");
const MORE_THAN_A_BATCH = 501;
const KEYED = {
  idempotencyKeyDigest: "digest-1",
  fingerprint: "print-1",
  idempotencyExpiresAt: new Date("2099-01-01T00:00:00.000Z"),
};

const rootOf = (
  executionId: string,
  fields: Partial<QueuedRootExecution> = {},
): QueuedRootExecution => ({
  tenantId: "default",
  executionId,
  threadId: "thread-1",
  workflow: "w",
  start: "s",
  status: ExecutionRecordStatus.Queued,
  payload: "secret",
  tenantWeight: 1,
  queuedAt: new Date("2026-01-05T09:00:00.000Z"),
  ...fields,
});

const treeOf = (rootExecutionId: string) => ({
  tenantId: "default",
  rootExecutionId,
  threadId: "thread-1",
  ownerId: undefined,
});

const eventOf = (root: string): Omit<SequencedExecutionEvent, "sequence"> => ({
  at: "2026-01-05T09:00:00.000Z",
  tenantId: "default",
  rootExecutionId: root,
  executionId: root,
  workflow: "w",
  event: {
    kind: "text-delta",
    step: { agent: "a", visit: 1, branch: "b", attempt: 1 },
    delta: "secret",
  },
});

/** The two stores of one instance, and what they log. */
async function stores() {
  const connection = await instanceConnection(database, "instance-1");
  const logger = new RecordingLogger();
  const clock = new VirtualClock();
  const context = new TestApplicationContext("instance-1");
  return {
    connection,
    logger,
    queue: new MongoRootExecutionQueueRepository(connection, clock, context, logger),
    streams: new MongoExecutionStreamRepository(connection, clock, logger),
  };
}

/** The trees marked erased, as an instance that does not know this version's collections leaves them. */
const markedByOlder = (...roots: readonly string[]): Promise<unknown> =>
  collectionOf(Collections.TreeFences).bulkWrite(
    roots.map((rootExecutionId) => ({
      updateOne: {
        filter: { _id: treeIdOf("default", rootExecutionId) },
        update: { $set: { tenantId: "default", rootExecutionId, erasedAt: new Date() } },
        upsert: true,
      },
    })),
  );

/** `count` queued roots of trees that are erased. */
async function plantedErased(count: number): Promise<void> {
  const roots = Array.from({ length: count }, (_, at) => `planted-${String(at)}`);
  await collectionOf(Collections.RootExecutionQueue).insertMany(
    roots.map((executionId) => ({
      _id: treeIdOf("default", executionId),
      tenantId: "default",
      executionId,
      status: "cancelled",
      payload: "secret",
      idempotencyKeyDigest: null,
      erased: false,
    })),
  );
  await markedByOlder(...roots);
}

const rootsOf = async (name: string): Promise<unknown[]> =>
  (await collectionOf(name).find().sort({ _id: 1 }).toArray()).map(
    (found) => found.rootExecutionId,
  );
const streamRoots = async () => ({
  heads: await rootsOf(Collections.ExecutionStreamHeads),
  events: await rootsOf(Collections.ExecutionStreamEvents),
});

/** A root that a worker answered. */
async function endedRoot(queue: RootExecutionQueueRepository): Promise<void> {
  await queue.enqueue(rootOf("ended"));
  const claimed = await queue.claimNextQueued();
  expect(claimed?.executionId).toBe("ended");
  await queue.completeIfClaimed(
    "default",
    "ended",
    claimed?.claimedAt ?? LONG_AGO,
    ExecutionRecordStatus.Answered,
  );
}

describe("the sweep finishes an erasure an older version ran", () => {
  it("of the root queue: a keyed root is tombstoned, any other deleted; another tree and another tenant keep theirs", async () => {
    const { queue, logger } = await stores();
    await queue.enqueue(rootOf("late-plain"));
    await queue.enqueue(rootOf("late-keyed", KEYED));
    await queue.enqueue(rootOf("live"));
    await queue.enqueue(rootOf("late-plain", { tenantId: "other" }));
    await markedByOlder("late-plain", "late-keyed");

    expect(await queue.deleteExpiredBefore(LONG_AGO)).toBe(2);

    expect(await queue.findByTenantIdAndExecutionId("default", "late-plain")).toBeUndefined();
    const keyed = await queue.findByTenantIdAndExecutionId("default", "late-keyed");
    expect(keyed).toMatchObject({ status: ExecutionRecordStatus.Cancelled, erased: true });
    expect(JSON.stringify(keyed)).not.toContain("secret");
    for (const kept of [
      { tenantId: "default", id: "live" },
      { tenantId: "other", id: "late-plain" },
    ])
      expect(await queue.findByTenantIdAndExecutionId(kept.tenantId, kept.id)).toMatchObject({
        payload: "secret",
      });
    expect(logger.entries).toEqual([
      {
        level: LogLevel.Warn,
        code: "root-queue.erasure-finished",
        message:
          "2 rows of agboss_root_execution_queue belonged to erased trees and were erased now: their erasure had not removed them " +
          "(an instance of an older version ran it, or it is still running)",
        time: expect.any(Date) as Date,
        attributes: { table: "agboss_root_execution_queue", rows: 2 },
      },
    ]);
    expect(await queue.deleteExpiredBefore(LONG_AGO)).toBe(0);
    expect(logger.entries).toHaveLength(1);
  });

  it("of the streams: the events go with their head, of a tree that has not ended too; another tree's stay", async () => {
    const { streams, logger } = await stores();
    for (const id of ["late-1", "late-2", "live"])
      await streams.appendBatch(treeOf(id), [eventOf(id), eventOf(id)], { maxEventsPerTree: 10 });
    await markedByOlder("late-1", "late-2");

    expect(await streams.deleteExpired(LONG_AGO, () => Promise.resolve(false))).toBe(2);

    expect(await streamRoots()).toEqual({ heads: ["live"], events: ["live", "live"] });
    expect(logger.entries).toMatchObject([
      {
        level: LogLevel.Warn,
        code: "execution-stream.erasure-finished",
        attributes: { table: "agboss_execution_stream_heads", rows: 2 },
      },
    ]);
    expect(logger.entries[0]?.message).toMatch(
      /^2 streams of agboss_execution_stream_heads belonged/,
    );
    expect(await streams.deleteExpired(LONG_AGO, () => Promise.resolve(false))).toBe(0);
    expect(logger.entries).toHaveLength(1);
  });

  it("more than one batch is finished in one sweep, and the expired rows of the same sweep are counted with it", async () => {
    const { queue, logger } = await stores();
    await plantedErased(MORE_THAN_A_BATCH);
    await endedRoot(queue);

    expect(await queue.deleteExpiredBefore(FAR_AHEAD)).toBe(MORE_THAN_A_BATCH + 1);

    expect(logger.entries).toMatchObject([{ attributes: { rows: MORE_THAN_A_BATCH } }]);
  });

  it("a clean-up that fails is logged and stops nothing: the expired rows and streams of the same sweep still go", async () => {
    const { connection, queue, streams, logger } = await stores();
    await endedRoot(queue);
    await streams.appendBatch(treeOf("old"), [eventOf("old")], {
      maxEventsPerTree: 10,
      expiresAt: new Date("2026-01-06T00:00:00.000Z"),
    });
    // the connection's `db` is a proxy that asks the driver's own for the collection: `this` is the driver's
    const broken = vi.spyOn(connection.db, "collection").mockImplementation(function (
      this: Db,
      name,
      options,
    ) {
      if (name === Collections.TreeFences) throw new Error("no fences");
      return Db.prototype.collection.call(this, name, options);
    });
    try {
      expect(await queue.deleteExpiredBefore(FAR_AHEAD)).toBe(1);
      expect(await streams.deleteExpired(FAR_AHEAD, () => Promise.resolve(true))).toBe(1);
    } finally {
      broken.mockRestore();
    }

    expect(await streamRoots()).toEqual({ heads: [], events: [] });
    expect(logger.entries).toMatchObject([
      { code: "root-queue.erasure-unfinished", attributes: { rows: 0 } },
      { code: "execution-stream.erasure-unfinished", attributes: { rows: 0 } },
    ]);
    expect(await queue.deleteExpiredBefore(LONG_AGO)).toBe(0);
    expect(logger.entries).toHaveLength(2);
  });
});
