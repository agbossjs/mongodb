import { ExecutionRecordStatus, type QueuedRootExecution } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import {
  Collections,
  MongoRootExecutionQueueRepository,
  type MongoConnection,
} from "../../src/index.js";
import { instanceConnection } from "../contracts/mongodb-store.js";
import { TestApplicationContext } from "../support/application-context.js";
import { testDatabase } from "../support/database.js";
import { RecordingLogger } from "../support/recording-logger.js";
import { digestsAt, gateCommits, NEIGHBOURS, Step } from "./rotation-support.js";

/**
 * One root of one business key while its `idempotencySecret` is replaced instance by instance (agbossjs/agboss#1628): two
 * instances hold its two digests the other way round, and a second document is a second run of the whole tree.
 */
const database = testDatabase();

const queueOn = (connection: MongoConnection, instanceId: string) =>
  new MongoRootExecutionQueueRepository(
    connection,
    new VirtualClock(),
    new TestApplicationContext(instanceId),
    new RecordingLogger(),
  );

/** The root `executionId` under business key `order`, as an instance at `step` queues it. */
const rootAt = (step: Step, executionId: string, order: string): QueuedRootExecution => {
  const own = digestsAt(step, order);
  return {
    tenantId: "default",
    executionId,
    threadId: "thread-1",
    workflow: "items-workflow",
    start: "items-start",
    status: ExecutionRecordStatus.Queued,
    payload: '{"input":{}}',
    tenantWeight: 1,
    queuedAt: new Date("2026-01-05T09:00:00.000Z"),
    idempotencyKeyDigest: own.businessKey,
    fingerprint: `print-${own.businessKey}`,
    ...(own.previousBusinessKey === undefined
      ? {}
      : {
          previousKeyDigest: own.previousBusinessKey,
          previousFingerprint: `print-${own.previousBusinessKey}`,
        }),
  };
};

describe("a root of one business key from two steps of a new secret's rollout", () => {
  it.each(NEIGHBOURS)(
    "at the same moment, the first stopped before its commit: one is queued (first: %s; then: %s)",
    async (one, other) => {
      const at = NEIGHBOURS.findIndex((pair) => pair[0] === one && pair[1] === other);
      const order = `race-${String(at)}`;
      const connections = await Promise.all([
        instanceConnection(database, "instance-1"),
        instanceConnection(database, "instance-2"),
      ]);
      const [held, behind] = [gateCommits(connections[0]), gateCommits(connections[1])];
      const early = queueOn(connections[0], "instance-1").enqueue(rootAt(one, `${order}-a`, order));
      await held.met;
      const late = queueOn(connections[1], "instance-2").enqueue(
        rootAt(other, `${order}-b`, order),
      );
      // the second meets the first one's lock, or is at its own commit: its transaction says which
      await behind.met;
      held.open();
      behind.open();

      expect((await early).kind).toBe("enqueued");
      expect(await late).toMatchObject({ kind: "replayed", row: { executionId: `${order}-a` } });
      const rows = await connections[0].db
        .collection(Collections.RootExecutionQueue)
        .find({ executionId: { $regex: `^${order}` } })
        .toArray();
      expect(rows.map((row): unknown => row.executionId)).toEqual([`${order}-a`]);
    },
  );

  it("many keys at once from both steps: each queued once, and no two instances block each other", async () => {
    const [a, b] = [
      queueOn(await instanceConnection(database, "instance-1"), "instance-1"),
      queueOn(await instanceConnection(database, "instance-2"), "instance-2"),
    ];
    const orders = Array.from({ length: 12 }, (_, index) => `many-${String(index)}`);

    const outcomes = await Promise.all(
      orders.map((order) =>
        Promise.all([
          a.enqueue(rootAt(Step.Prepared, `${order}-a`, order)),
          b.enqueue(rootAt(Step.Rotated, `${order}-b`, order)),
        ]),
      ),
    );

    expect(outcomes.map((pair) => pair.map(({ kind }) => kind).sort())).toEqual(
      orders.map(() => ["enqueued", "replayed"]),
    );
  });
});
