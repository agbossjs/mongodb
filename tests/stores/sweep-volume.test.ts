/**
 * agbossjs/agboss#1628 — what a sweep of the root queue costs. It has no index of the erased trees: it looks at the roots that
 * are kept and at the fence of each by its key. A file of its own: no mutation shard runs it. The time is printed.
 */
import { VirtualClock } from "@agboss/core/testing";
import { seconds } from "@agboss/core/units";
import { beforeEach, describe, expect, it } from "vitest";
import { Collections, MongoRootExecutionQueueRepository } from "../../src/index.js";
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
/** What the sweep's cost is measured on (agbossjs/agboss#1628): it has no index of erased trees, it looks at the kept rows. */
const KEPT = 100_000;
const SWEEP_LIMIT = seconds(10);
/** The root queue of an instance, and what it logs. */
async function rootQueue() {
  const connection = await instanceConnection(database, "instance-1");
  const logger = new RecordingLogger();
  const clock = new VirtualClock();
  const context = new TestApplicationContext("instance-1");
  return {
    logger,
    queue: new MongoRootExecutionQueueRepository(connection, clock, context, logger),
  };
}

describe("the cost of the sweep", () => {
  it("a sweep over 100,000 kept roots, none of an erased tree, ends within 10 seconds", async () => {
    const { queue, logger } = await rootQueue();
    const ids = Array.from({ length: KEPT }, (_, at) => `kept-${String(at)}`);
    await collectionOf(Collections.RootExecutionQueue).insertMany(
      ids.map((executionId) => ({
        _id: treeIdOf("default", executionId),
        tenantId: "default",
        executionId,
        status: "answered",
        idempotencyKeyDigest: null,
        erased: false,
      })),
    );
    await collectionOf(Collections.TreeFences).insertMany(
      ids.map((rootExecutionId) => ({
        _id: treeIdOf("default", rootExecutionId),
        tenantId: "default",
        rootExecutionId,
      })),
    );

    const from = performance.now();
    const swept = await queue.deleteExpiredBefore(LONG_AGO);
    const elapsed = performance.now() - from;

    process.stdout.write(
      `[sweep-volume] a sweep over ${String(KEPT)} kept roots took ${elapsed.toFixed(0)} ms\n`,
    );
    expect(swept).toBe(0);
    expect(logger.entries).toEqual([]);
    expect(elapsed).toBeLessThan(SWEEP_LIMIT);
  });
});
