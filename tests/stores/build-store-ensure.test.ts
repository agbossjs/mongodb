/**
 * agbossjs/agboss#1628 — `ensureSnapshot` beside a sweep of the snapshots, on a real server: a root is queued by an instance no sweep can
 * see alive, so the snapshot it names is saved again after its row is committed. Whichever of the two transactions is first, the
 * other conflicts and runs again, and the snapshot of a queued root is there when both are over.
 */
import { ExecutionRecordStatus, type QueuedRootExecution } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { Collections, MongoRootExecutionQueueRepository } from "../../src/index.js";
import type { SnapshotDocument } from "../../src/stores/builds/build-documents.js";
import { MongoBuildStore } from "../../src/stores/builds/build-store.js";
import { idOf } from "../../src/stores/keys.js";
import { instanceConnection } from "../contracts/mongodb-store.js";
import { TestApplicationContext } from "../support/application-context.js";
import { emptyAll, testDatabase } from "../support/database.js";
import {
  begunBefore,
  conflictOn,
  heldCall,
  holdSnapshotSweep,
} from "../support/held-snapshot-sweep.js";
import { RecordingLogger } from "../support/recording-logger.js";

const database = testDatabase();
beforeEach(() => emptyAll(database.url()));

const APP = "ensure-app";
const SINCE = new Date("2100-01-01T00:00:00.000Z").getTime();
const SNAPSHOT = {
  application: APP,
  snapshotHash: "h-queued",
  snapshotFormatVersion: 2,
  payload: '{"build":"queued"}',
};
const queued = (executionId: string): QueuedRootExecution => ({
  tenantId: "default",
  executionId,
  threadId: "thread-1",
  workflow: "w",
  start: "s",
  status: ExecutionRecordStatus.Queued,
  payload: "{}",
  tenantWeight: 1,
  queuedAt: new Date("2026-01-05T09:00:00.000Z"),
  buildId: "b-queued",
  snapshotHash: SNAPSHOT.snapshotHash,
  buildSequence: 1,
});

/** The build store and the root queue of one instance. */
async function instance() {
  const connection = await instanceConnection(database, "instance-1");
  const clock = new VirtualClock();
  return {
    connection,
    builds: new MongoBuildStore(connection, clock),
    queue: new MongoRootExecutionQueueRepository(
      connection,
      clock,
      new TestApplicationContext("instance-1"),
      new RecordingLogger(),
    ),
  };
}

describe("ensureSnapshot", () => {
  it("saves a snapshot that is gone, once, and moves no rank", async () => {
    const { builds } = await instance();
    await builds.registerBuild({ ...SNAPSHOT, buildId: "b-queued", workflowConfigs: {} });
    const ranks = await builds.listBuilds(APP);
    expect(await builds.sweepSnapshots(APP, SINCE)).toBe(1);

    await builds.ensureSnapshot(SNAPSHOT);
    await builds.ensureSnapshot({ ...SNAPSHOT, payload: "another" });

    const { snapshotHash, snapshotFormatVersion, payload } = SNAPSHOT;
    expect(await builds.listSnapshots(APP)).toEqual([
      { snapshotHash, snapshotFormatVersion, payload },
    ]);
    expect(await builds.listBuilds(APP)).toEqual(ranks);
  });

  it("a root queued beside a sweep that has read the queues: the call waits for the sweep, then saves the snapshot it removed", async () => {
    const { builds, queue, connection } = await instance();
    await builds.registerBuild({ ...SNAPSHOT, buildId: "b-queued", workflowConfigs: {} });
    const sweep = await holdSnapshotSweep(connection, APP, SINCE);

    expect(await queue.enqueue(queued("r-1"))).toMatchObject({ kind: "enqueued" });
    const ensured = builds.ensureSnapshot(SNAPSHOT);
    const first = await Promise.race([
      ensured.then(() => "ensured"),
      sweep.blocked().then(() => "waits"),
    ]);
    await sweep.commit();
    await ensured;

    expect(first).toBe("waits");
    expect((await builds.listSnapshots(APP)).map((one) => one.snapshotHash)).toEqual(["h-queued"]);
    expect(await builds.sweepSnapshots(APP, SINCE)).toBe(0);
  });

  it("a call still open: a sweep beside it conflicts, runs again after it, and keeps the snapshot", async () => {
    const { builds, queue, connection } = await instance();
    await builds.registerBuild({ ...SNAPSHOT, buildId: "b-queued", workflowConfigs: {} });
    await queue.enqueue(queued("r-1"));
    const other = await instanceConnection(database, "instance-2");
    const conflicted = conflictOn(other);
    const commit = await heldCall(connection, () => builds.ensureSnapshot(SNAPSHOT));

    const swept = new MongoBuildStore(other, new VirtualClock()).sweepSnapshots(APP, SINCE);
    const first = await Promise.race([
      swept.then(() => "swept"),
      conflicted.then(() => "conflicted"),
    ]);
    await commit();

    expect(first).toBe("conflicted");
    expect(await swept).toBe(0);
    expect((await builds.listSnapshots(APP)).map((one) => one.snapshotHash)).toEqual(["h-queued"]);
  });

  it("two calls at once for one snapshot that is gone: the later conflicts, runs again, and it is saved once", async () => {
    const { builds, connection } = await instance();
    const other = await instanceConnection(database, "instance-2");
    const conflicted = conflictOn(other);
    const commit = await heldCall(connection, () => builds.ensureSnapshot(SNAPSHOT));

    const second = new MongoBuildStore(other, new VirtualClock()).ensureSnapshot(SNAPSHOT);
    const first = await Promise.race([
      second.then(() => "saved"),
      conflicted.then(() => "conflicted"),
    ]);
    await commit();
    await second;

    expect(first).toBe("conflicted");
    expect((await builds.listSnapshots(APP)).map((one) => one.snapshotHash)).toEqual(["h-queued"]);
  });

  it("the snapshot committed by another after the call's transaction began: a conflict that runs it again, no duplicate key", async () => {
    const { builds, connection } = await instance();
    const _id = idOf(APP, SNAPSHOT.snapshotHash);
    const createdAt = new Date("2026-01-05T09:00:00.000Z");
    // no guard is written beside it, so the two meet on the snapshot itself
    const runs = begunBefore(connection, () =>
      connection.db
        .collection<SnapshotDocument>(Collections.Snapshots)
        .insertOne({ _id, ...SNAPSHOT, createdAt }),
    );

    await expect(builds.ensureSnapshot({ ...SNAPSHOT, payload: "another" })).resolves.toBe(
      undefined,
    );

    expect(runs()).toBe(2);
    expect((await builds.listSnapshots(APP)).map((one) => one.payload)).toEqual([SNAPSHOT.payload]);
  });

  it("a registration beside a sweep that has decided conflicts too: the build that registers finds its snapshot", async () => {
    const { builds, connection } = await instance();
    const registration = { ...SNAPSHOT, buildId: "b-queued", workflowConfigs: {} };
    await builds.registerBuild(registration);
    const sweep = await holdSnapshotSweep(connection, APP, SINCE);

    const registered = builds.registerBuild(registration);
    const first = await Promise.race([
      registered.then(() => "registered"),
      sweep.blocked().then(() => "conflicted"),
    ]);
    await sweep.commit();

    expect(first).toBe("conflicted");
    expect(await registered).toMatchObject({ isNew: false, buildSequence: 1 });
    expect((await builds.listSnapshots(APP)).map((one) => one.snapshotHash)).toEqual(["h-queued"]);
  });
});
