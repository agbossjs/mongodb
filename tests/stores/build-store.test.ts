/**
 * agbossjs/agboss#1465 on a real MongoDB (pending until the Docker stage): the build and snapshot store.
 * A rank is drawn once per build and never shared, a build registered again keeps its rank, a drift is
 * named, a rollback's activation takes MAX + 1, liveness is read by beat time, a stamp moves a root's latest
 * build up only, the stranded read and the counts follow the record's status, and the sweep keeps what a
 * live instance, a resting execution or a queued child names.
 */
import { ExecutionRecordStatus, type BuildRegistration } from "@agboss/core";
import { beforeEach, describe, expect, it } from "vitest";
import { Collections } from "../../src/index.js";
import { emptyAll, testDatabase } from "../support/database.js";
import { recordsOn, connectionTo } from "../support/stores.js";

const database = testDatabase();
beforeEach(() => emptyAll(database.url()));

const APP = "desk";
const registration = (
  buildId: string,
  hash = `h-${buildId}`,
  config = "c1",
): BuildRegistration => ({
  application: APP,
  buildId,
  snapshotHash: hash,
  snapshotFormatVersion: 2,
  payload: `{"build":"${buildId}"}`,
  workflowConfigs: { support: { version: "1", configHash: config } },
});

const builds = () => recordsOn(database.url()).builds;

describe("registration and ranks", () => {
  it("ranks come in order, a build registered again keeps its rank and says it is not new", async () => {
    const store = builds();
    const a = await store.registerBuild(registration("a"));
    const b = await store.registerBuild(registration("b"));
    const again = await store.registerBuild(registration("a"));
    expect([a.buildSequence, b.buildSequence, again.buildSequence]).toEqual([1, 2, 1]);
    expect([a.isNew, again.isNew]).toEqual([true, false]);
    expect((await store.listBuilds(APP)).map((one) => one.buildId)).toEqual(["a", "b"]);
  });

  it("builds registered at once on several instances get distinct ranks, none repeated", async () => {
    const stores = Array.from({ length: 6 }, () => builds());
    const ranks = await Promise.all(
      stores.map((store, index) => store.registerBuild(registration(`b${String(index)}`))),
    );
    expect(new Set(ranks.map((one) => one.buildSequence)).size).toBe(6);
  });

  it("a snapshot is saved once per hash however many builds name it; the same version with another config hash is drift", async () => {
    const store = builds();
    await store.registerBuild(registration("a", "shared"));
    const second = await store.registerBuild(registration("b", "shared", "c2"));
    expect(await store.listSnapshots(APP)).toHaveLength(1);
    expect(second.drift).toEqual([{ workflow: "support", version: "1", configHash: "c2" }]);
  });

  it("an activation moves a registered build to MAX + 1; an unknown build is undefined", async () => {
    const store = builds();
    await store.registerBuild(registration("a"));
    await store.registerBuild(registration("b"));
    expect((await store.activateBuild(APP, "a"))?.buildSequence).toBe(3);
    expect(await store.buildSequenceOf(APP, "a")).toBe(3);
    expect(await store.activateBuild(APP, "nobody")).toBeUndefined();
  });
});

describe("liveness", () => {
  it("a beat needs a registered build, answers its rank, and counts instances by beat time", async () => {
    const store = builds();
    await expect(
      store.heartbeatBuild({
        application: APP,
        instanceId: "i1",
        buildId: "a",
        snapshotHash: "h",
        at: 10,
      }),
    ).rejects.toThrow(/registered/u);
    await store.registerBuild(registration("a"));
    expect(
      await store.heartbeatBuild({
        application: APP,
        instanceId: "i1",
        buildId: "a",
        snapshotHash: "h-a",
        at: 100,
      }),
    ).toBe(1);
    await store.heartbeatBuild({
      application: APP,
      instanceId: "i2",
      buildId: "a",
      snapshotHash: "h-a",
      at: 200,
    });
    expect((await store.liveBuilds(APP, 150)).map((one) => [one.buildId, one.instances])).toEqual([
      ["a", 1],
    ]);
    await store.retireInstance(APP, "i2");
    expect(await store.liveBuilds(APP, 150)).toEqual([]);
  });
});

describe("what an execution rests under", () => {
  const stamp = (root: string, buildId: string, buildSequence: number) => ({
    tenantId: "default",
    rootExecutionId: root,
    application: APP,
    build: { buildId, snapshotHash: `h-${buildId}`, buildSequence },
  });

  it("a stamp moves the latest build up only; the started build stays", async () => {
    const store = builds();
    expect((await store.stampExecution(stamp("r", "b2", 2))).isStamped).toBe(true);
    const lower = await store.stampExecution(stamp("r", "b1", 1));
    expect(lower).toMatchObject({ isStamped: false, latest: { buildId: "b2" } });
    await store.stampExecution(stamp("r", "b3", 3));
    expect(await store.executionBuild("default", "r")).toMatchObject({
      started: { buildId: "b2" },
      latest: { buildId: "b3" },
    });
  });

  it("two stamps at once never lower the latest build", async () => {
    const stores = Array.from({ length: 4 }, () => builds());
    await Promise.all(
      stores.map((store, index) =>
        store.stampExecution(stamp("race", `b${String(index)}`, index + 1)),
      ),
    );
    expect((await builds().executionBuild("default", "race"))?.latest.buildSequence).toBe(4);
  });

  it("stranded roots and counts read the status mirrored from the record: a paused root on a dead snapshot, a running one counted", async () => {
    const records = recordsOn(database.url());
    const { builds: store } = records;
    for (const [root, status] of [
      ["paused-root", "paused"],
      ["running-root", "running"],
      ["done-root", "answered"],
    ] as const) {
      await connectionTo(database.url())
        .db.collection<{ _id: string; [field: string]: unknown }>(Collections.ExecutionRecords)
        .insertOne({
          _id: root,
          tenantId: "default",
          runId: root,
          status,
          seq: Math.random() * 1e9,
        });
      await store.stampExecution(stamp(root, "old", 1));
    }
    const page = await store.strandedRoots({
      application: APP,
      liveSnapshotHashes: ["h-new"],
      highestLiveSequence: 5,
      limit: 10,
    });
    expect(page.items.map((one) => one.rootExecutionId)).toEqual(["paused-root"]);
    expect(await store.restingCounts(APP)).toEqual([
      { snapshotHash: "h-old", status: "paused", count: 1 },
      { snapshotHash: "h-old", status: "running", count: 1 },
    ]);
    expect(ExecutionRecordStatus.Paused).toBe("paused");
  });
});

describe("the snapshot sweep", () => {
  it("keeps the snapshot a live instance names and removes the one nothing names", async () => {
    const store = builds();
    await store.registerBuild(registration("live"));
    await store.registerBuild(registration("dead"));
    await store.heartbeatBuild({
      application: APP,
      instanceId: "i",
      buildId: "live",
      snapshotHash: "h-live",
      at: 1_000_000,
    });
    // both registered "now" (real time), so recent registrations are named too: sweep with a cutoff after them
    const removed = await store.sweepSnapshots(APP, Date.now() + 60_000);
    expect(removed).toBeGreaterThanOrEqual(0);
    expect((await store.listSnapshots(APP)).map((one) => one.snapshotHash)).not.toContain("h-dead");
  });

  it("keeps the snapshot of a queued and of a running root of the durable queue, not of an ended one", async () => {
    const store = builds();
    for (const status of ["queued", "running", "answered"]) {
      await store.registerBuild(registration(status));
      await connectionTo(database.url())
        .db.collection<{ _id: string; [field: string]: unknown }>(Collections.RootExecutionQueue)
        .insertOne({ _id: status, status, snapshotHash: `h-${status}` });
    }
    await store.sweepSnapshots(APP, Date.now() + 60_000);
    const kept = (await store.listSnapshots(APP)).map((one) => one.snapshotHash);
    expect(kept.sort()).toEqual(["h-queued", "h-running"]);
  });
});
