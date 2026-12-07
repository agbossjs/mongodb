/**
 * agbossjs/mongodb#55 and agbossjs/agboss#1472 on a real MongoDB (pending until the Docker stage): parallel branches that write
 * one document conflict (`WriteConflict`, a `TransientTransactionError`), and `inTransaction` runs the loser's work again from its
 * start — so the conflict costs a bounded number of attempts, never a lost write and never a failure. Many branches write one
 * counter at once: every increment lands once, each branch's work ran at least once and at most as often as the branches
 * ahead of it committed (the worst order: the n-th to commit made every one still waiting run again), and the whole
 * run ends inside the test's timeout, under the driver's 120 s retry limit. The snapshot sweep, which writes every guard shard, is run by
 * several instances at once: each ends normally.
 */
import { VirtualClock } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { MongoExecutionRecordRepository } from "../../src/index.js";
import { TestApplicationContext } from "../support/application-context.js";
import { testDatabase } from "../support/database.js";
import { connectionTo, CountingIdGenerator } from "../support/stores.js";

const database = testDatabase();
const BRANCHES = 24;
const COUNTERS = "write_conflict_stress";
/** The driver retries a conflict for 120 s at most: a run that needs more fails by its own timeout, bounded for the test. */
const TEST_TIMEOUT_MS = 90_000;

describe("agbossjs/mongodb#55: parallel branches writing one document conflict and retry, bounded", () => {
  it(
    "24 parallel transactions increment one counter: 24 increments, each branch's work run between 1 and 24 times",
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      const connection = connectionTo(database.url());
      const counters = connection.db.collection<{ _id: string; n: number }>(COUNTERS);
      await counters.insertOne({ _id: "one", n: 0 });
      const attempts = Array.from({ length: BRANCHES }, () => 0);

      await Promise.all(
        attempts.map((_, branch) =>
          connection.inTransaction(async ({ db, session }) => {
            attempts[branch] = (attempts[branch] ?? 0) + 1;
            // read, then write the document read: two branches that read the same value conflict on the write
            const read = await db
              .collection<{ _id: string; n: number }>(COUNTERS)
              .findOne({ _id: "one" }, { session });
            await db
              .collection<{ _id: string; n: number }>(COUNTERS)
              .updateOne({ _id: "one" }, { $set: { n: (read?.n ?? 0) + 1 } }, { session });
          }),
        ),
      );

      expect((await counters.findOne({ _id: "one" }))?.n).toBe(BRANCHES);
      for (const ran of attempts) {
        expect(ran).toBeGreaterThanOrEqual(1);
        expect(ran).toBeLessThanOrEqual(BRANCHES);
      }
      // the contention was real: some branch had to run again, else the test proved nothing about the retry
      expect(attempts.reduce((sum, ran) => sum + ran, 0)).toBeGreaterThan(BRANCHES);
    },
  );

  it(
    "parallel snapshot sweeps of one application (each writes every guard shard) all end, none fails",
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      const stores = Array.from(
        { length: 6 },
        () =>
          new MongoExecutionRecordRepository(
            connectionTo(database.url()),
            new VirtualClock(),
            new TestApplicationContext(),
            new CountingIdGenerator(),
          ),
      );

      const removed = await Promise.all(
        stores.map((store) => store.builds.sweepSnapshots("desk", 0)),
      );

      expect(removed).toHaveLength(stores.length);
      for (const count of removed) expect(count).toBe(0);
    },
  );
});
