/**
 * An enqueue racing the erasure of its tree on a real MongoDB (agbossjs/agboss#1614, #1471): a queued root is no claim, so its
 * enqueue makes the tree's fence document and deletes it again in one transaction. That write must still conflict with the
 * mark of an erasure, whichever comes first — else an erasure that marked the tree and emptied the queue before the enqueue
 * commits leaves the payload behind. No timer decides that the two met: a transaction that runs a second time conflicted.
 */
import {
  ErasureKind,
  ExecutionRecordStatus,
  StoreClock,
  StoreTimeSource,
  type QueuedRootExecution,
} from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import type { ClientSession, Db } from "mongodb";
import { beforeEach, describe, expect, it } from "vitest";
import {
  Collections,
  MongoExecutionLeaseRepository,
  MongoRootExecutionQueueRepository,
  type MongoConnection,
} from "../../src/index.js";
import { isErasedLeavingNone } from "../../src/stores/erasure/erasure-guard.js";
import { markedErased } from "../../src/stores/erasure/erasure-trees.js";
import { HandClock } from "../contracts/lease-races.js";
import { instanceConnection } from "../contracts/mongodb-store.js";
import { TestApplicationContext } from "../support/application-context.js";
import { emptyAll, testDatabase } from "../support/database.js";
import { RecordingLogger } from "../support/recording-logger.js";

const database = testDatabase();
beforeEach(() => emptyAll(database.url()));

const ROUNDS = 40;
const TREE = { tenantId: "default", rootExecutionId: "root-1" };

const rootOf = (executionId: string): QueuedRootExecution => ({
  tenantId: "default",
  executionId,
  threadId: "thread-1",
  workflow: "w",
  start: "s",
  status: ExecutionRecordStatus.Queued,
  payload: "secret",
  tenantWeight: 1,
  queuedAt: new Date("2026-01-05T09:00:00.000Z"),
});

const queueOn = (connection: MongoConnection, instanceId: string) =>
  new MongoRootExecutionQueueRepository(
    connection,
    new VirtualClock(),
    new TestApplicationContext(instanceId),
    new RecordingLogger(),
  );

const tenantErasure = {
  scope: { kind: ErasureKind.Tenant, tenantId: "default" },
  keys: () => Promise.resolve({ roots: [], threads: [] }),
} as const;

/** `work` in a transaction of `connection`; `conflicted` settles once it has to run again. */
function retried<T>(
  connection: MongoConnection,
  work: (db: Db, session: ClientSession) => Promise<T>,
): { readonly outcome: Promise<T>; readonly conflicted: Promise<"conflicted"> } {
  let again = (): void => undefined;
  const conflicted = new Promise<"conflicted">((resolve) => {
    again = () => {
      resolve("conflicted");
    };
  });
  let runs = 0;
  const outcome = connection.inTransaction(({ db, session }) => {
    runs += 1;
    if (runs === 2) again();
    return work(db, session);
  });
  return { outcome, conflicted };
}

/** What `held` did first and `racing` after it, met while `held` was still open: how they met, and what `racing` gave. */
async function met<T>(
  held: MongoConnection,
  first: (db: Db, session: ClientSession) => Promise<unknown>,
  racing: () => ReturnType<typeof retried<T>>,
): Promise<{ readonly how: string; readonly outcome: T }> {
  const other: { race?: ReturnType<typeof retried<T>>; how: string } = { how: "never met" };
  await held.inTransaction(async ({ db, session }) => {
    await first(db, session);
    other.race ??= racing();
    other.how = await Promise.race([
      other.race.conflicted,
      other.race.outcome.then(() => "not held back"),
    ]);
  });
  if (other.race === undefined) throw new Error("nothing raced");
  return { how: other.how, outcome: await other.race.outcome };
}

describe("an enqueue and the erasure of its tree, which has no fence document yet", () => {
  it("the mark of an erasure is held back by the enqueue's document, made and deleted in its open transaction", async () => {
    const writer = await instanceConnection(database, "instance-1");
    const eraser = await instanceConnection(database, "instance-2");

    const { how, outcome } = await met(
      writer,
      (db, session) => isErasedLeavingNone(db, session, TREE),
      () => retried(eraser, (db, session) => markedErased(db, session, TREE, new Date())),
    );

    expect(how).toBe("conflicted");
    expect(outcome).toBe(true);
    const fences = eraser.db.collection(Collections.TreeFences);
    expect(await fences.countDocuments({ erasedAt: { $ne: null } })).toBe(1);
  });

  it("the enqueue is held back by a mark still open, then finds the tree erased", async () => {
    const writer = await instanceConnection(database, "instance-1");
    const eraser = await instanceConnection(database, "instance-2");

    const { how, outcome } = await met(
      eraser,
      (db, session) => markedErased(db, session, TREE, new Date()),
      () => retried(writer, (db, session) => isErasedLeavingNone(db, session, TREE)),
    );

    expect(how).toBe("conflicted");
    expect(outcome).toBe(true);
  });

  it("the two at once, round after round: no payload is left, whoever was first", async () => {
    const eraser = await instanceConnection(database, "instance-2");
    const queue = queueOn(await instanceConnection(database, "instance-1"), "instance-1");
    const erasing = queueOn(eraser, "instance-2");
    const leases = new MongoExecutionLeaseRepository(
      eraser,
      new StoreClock(StoreTimeSource.Test, new HandClock()),
      new TestApplicationContext("instance-2"),
    );
    const erase = async (rootExecutionId: string): Promise<void> => {
      await leases.markErased({ tenantId: "default", rootExecutionId });
      await erasing.eraseData(tenantErasure);
    };

    for (let round = 0; round < ROUNDS; round += 1) {
      const id = `root-${String(round)}`;
      await Promise.all([queue.enqueue(rootOf(id)), erase(id)]);

      expect(await queue.findByTenantIdAndExecutionId("default", id), id).toBeUndefined();
      expect(await queue.enqueue(rootOf(id))).toEqual({ kind: "erased" });
    }
  });
});
