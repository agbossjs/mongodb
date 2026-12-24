/**
 * agbossjs/agboss#1465 on a recording fake (no server): the commands the build store sends — each inside the
 * transaction's session, with the filter, the options and the order the guarantees rest on (the rank is drawn
 * from the top of the same transaction, a stamp moves up only, a sweep writes every guard shard).
 */
import { ExecutionRecordStatus, type BuildStamp } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { Collections } from "../../src/index.js";
import { mirroredGone, mirroredStatus } from "../../src/stores/builds/build-mirror.js";
import { MongoBuildStore } from "../../src/stores/builds/build-store.js";
import { GUARD_SHARDS } from "../../src/stores/builds/build-executions.js";
import { idOf } from "../../src/stores/keys.js";

const SESSION = { id: "session" };
const NOW = new Date("2026-03-01T00:00:00.000Z");

interface Call {
  readonly collection: string;
  readonly method: string;
  readonly args: readonly unknown[];
}

const DEFAULTS: Record<string, unknown> = {
  findOne: null,
  findOneAndUpdate: null,
  updateOne: { matchedCount: 1 },
  updateMany: { matchedCount: 1 },
  insertOne: { acknowledged: true },
  deleteOne: { deletedCount: 1 },
  deleteMany: { deletedCount: 0 },
  distinct: [],
};

/** A database that logs every command, answers from `script` (by `collection.method`, in order) or by default. */
function fakeWorld(script: Record<string, unknown[]> = {}) {
  const calls: Call[] = [];
  const queued = new Map(Object.entries(script).map(([key, answers]) => [key, [...answers]]));
  const answer = (key: string, method: string): unknown => {
    const list = queued.get(key);
    return list !== undefined && list.length > 0 ? list.shift() : DEFAULTS[method];
  };
  const collection = (name: string) =>
    new Proxy(
      {},
      {
        get:
          (_target, method: string) =>
          (...args: unknown[]) => {
            calls.push({ collection: name, method, args });
            if (method !== "find" && method !== "aggregate")
              return Promise.resolve(answer(`${name}.${method}`, method));
            const cursor = {
              sort: (...sortArgs: unknown[]) => {
                calls.push({ collection: name, method: "sort", args: sortArgs });
                return cursor;
              },
              limit: (...limitArgs: unknown[]) => {
                calls.push({ collection: name, method: "limit", args: limitArgs });
                return cursor;
              },
              toArray: () => Promise.resolve(queued.get(`${name}.${method}`)?.shift() ?? []),
            };
            return cursor;
          },
      },
    );
  const db = { collection };
  const connection = {
    db,
    inTransaction: (work: (transaction: unknown) => Promise<unknown>) =>
      work({ db, session: SESSION }),
  };
  const store = new MongoBuildStore(connection as never, { now: () => NOW });
  const of = (collectionName: string, method?: string): Call[] =>
    calls.filter(
      (call) =>
        call.collection === collectionName && (method === undefined || call.method === method),
    );
  return { calls, db, store, connection, of };
}

const build = { buildId: "b-1", snapshotHash: "h-1", buildSequence: 4 };
const stamp = (extra: Partial<BuildStamp> = {}): BuildStamp => ({
  tenantId: "t",
  rootExecutionId: "r",
  application: "desk",
  build,
  ...extra,
});

describe("a stamp", () => {
  it("writes the root's guard shard, locks the record's status, inserts once and moves up only, all in the session", async () => {
    const world = fakeWorld({
      [`${Collections.ExecutionRecords}.findOneAndUpdate`]: [{ status: "paused" }],
    });

    const outcome = await world.store.stampExecution(stamp());

    // 't' + NUL + 'r' sums to 230: shard 6 of 16
    expect(world.of(Collections.BuildGuards).map((call) => call.args)).toStrictEqual([
      [{ _id: idOf("desk", 6) }, { $inc: { touches: 1 } }, { upsert: true, session: SESSION }],
    ]);
    expect(world.of(Collections.ExecutionRecords).map((call) => call.args)).toStrictEqual([
      [
        { tenantId: "t", runId: "r" },
        { $inc: { buildStamps: 1 } },
        { session: SESSION, returnDocument: "after", projection: { status: 1 } },
      ],
    ]);
    const [insert, move] = world.of(Collections.ExecutionBuilds, "updateOne");
    expect(insert?.args).toStrictEqual([
      { _id: idOf("t", "r") },
      {
        $setOnInsert: {
          ...{ tenantId: "t", rootExecutionId: "r", application: "desk" },
          ...{ startedBuildId: "b-1", startedSnapshotHash: "h-1", startedBuildSequence: 4 },
          ...{ latestBuildId: "b-1", latestSnapshotHash: "h-1", latestBuildSequence: 4 },
          ...{ unattestedReason: null, status: "paused" },
        },
      },
      { upsert: true, session: SESSION },
    ]);
    expect(move?.args).toStrictEqual([
      { _id: idOf("t", "r"), latestBuildSequence: { $lte: 4 } },
      { $set: { latestBuildId: "b-1", latestSnapshotHash: "h-1", latestBuildSequence: 4 } },
      { session: SESSION },
    ]);
    expect(world.of(Collections.ExecutionBuilds, "findOne").map((call) => call.args)).toStrictEqual(
      [[{ _id: idOf("t", "r") }, { session: SESSION }]],
    );
    expect(outcome).toStrictEqual({ isStamped: true, latest: build });
  });

  it("mirrors `gone` for a root with no record, keeps an unattested reason, and reads the latest back from the document", async () => {
    const world = fakeWorld({
      [`${Collections.ExecutionBuilds}.updateOne`]: [{}, { matchedCount: 0 }],
      [`${Collections.ExecutionBuilds}.findOne`]: [
        {
          ...{ application: "desk", startedBuildId: "b-0", startedSnapshotHash: "h-0" },
          ...{ startedBuildSequence: 2, latestBuildId: "b-9", latestSnapshotHash: "h-9" },
          ...{ latestBuildSequence: 9 },
        },
      ],
    });

    const outcome = await world.store.stampExecution(stamp({ unattestedReason: "no snapshot" }));

    const [insert] = world.of(Collections.ExecutionBuilds, "updateOne");
    expect(insert?.args[1]).toMatchObject({
      $setOnInsert: { status: "gone", unattestedReason: "no snapshot" },
    });
    expect(outcome).toStrictEqual({
      isStamped: false,
      latest: { buildId: "b-9", snapshotHash: "h-9", buildSequence: 9 },
    });
  });

  it("answers its own build when the document cannot be read back", async () => {
    const world = fakeWorld();

    expect(await world.store.stampExecution(stamp())).toStrictEqual({
      isStamped: true,
      latest: build,
    });
  });

  it("spreads over the guard shards by the characters of the root, never beyond the 16", async () => {
    const shards = new Set<unknown>();
    for (const root of ["a", "b", "r", "run-1", "run-2", "xyz"]) {
      const world = fakeWorld();
      await world.store.stampExecution(stamp({ rootExecutionId: root }));
      const [guard] = world.of(Collections.BuildGuards);
      shards.add((guard?.args[0] as { _id: string })._id);
    }

    expect(shards.size).toBeGreaterThan(3);
    expect(GUARD_SHARDS).toBe(16);
  });

  it("reads the build a root rests under by its id, outside any session", async () => {
    const world = fakeWorld();

    expect(await world.store.executionBuild("t", "r")).toBeUndefined();
    expect(world.of(Collections.ExecutionBuilds, "findOne").map((call) => call.args)).toStrictEqual(
      [[{ _id: idOf("t", "r") }]],
    );
  });
});

describe("the status mirrored into the execution's build document", () => {
  it("is set for the run's own id in the session, and for none when the run has no id", async () => {
    const world = fakeWorld();

    await mirroredStatus(
      world.db as never,
      SESSION as never,
      { tenantId: "t", runId: "r" },
      "done",
    );
    await mirroredStatus(world.db as never, SESSION as never, { tenantId: "t" }, "done");
    await mirroredStatus(world.db as never, SESSION as never, { tenantId: "t", runId: null }, "x");

    expect(world.calls).toStrictEqual([
      {
        collection: Collections.ExecutionBuilds,
        method: "updateOne",
        args: [{ _id: idOf("t", "r") }, { $set: { status: "done" } }, { session: SESSION }],
      },
    ]);
  });

  it("is `gone` for every run of a swept thread in one command, and for none of no runs", async () => {
    const world = fakeWorld();

    await mirroredGone(world.db as never, SESSION as never, "t", []);
    await mirroredGone(world.db as never, SESSION as never, "t", ["r1", "r2"]);

    expect(world.calls).toStrictEqual([
      {
        collection: Collections.ExecutionBuilds,
        method: "updateMany",
        args: [
          { tenantId: "t", rootExecutionId: { $in: ["r1", "r2"] } },
          { $set: { status: "gone" } },
          { session: SESSION },
        ],
      },
    ]);
  });
});

describe("a registration and an activation", () => {
  const registration = {
    ...{ application: "desk", buildId: "b-1", snapshotHash: "h-1" },
    ...{ snapshotFormatVersion: 2, payload: "{}" },
    workflowConfigs: { support: { version: "1", configHash: "c1" } },
  };
  const top = { buildId: "b-0", snapshotHash: "h-0", buildSequence: 4 };

  it("saves the snapshot once, reads drift and the top rank inside the session, and inserts the next rank", async () => {
    const world = fakeWorld({ [`${Collections.Builds}.find`]: [[top]] });

    const registered = await world.store.registerBuild(registration);

    expect(world.of(Collections.Snapshots, "updateOne")[0]?.args).toStrictEqual([
      { _id: idOf("desk", "h-1") },
      {
        $setOnInsert: {
          ...{ application: "desk", snapshotHash: "h-1", snapshotFormatVersion: 2 },
          ...{ payload: "{}", createdAt: NOW },
        },
      },
      { upsert: true, session: SESSION },
    ]);
    expect(world.of(Collections.Builds, "findOne").map((call) => call.args)).toStrictEqual([
      [{ _id: idOf("desk", "b-1") }, { session: SESSION }],
      [
        {
          application: "desk",
          buildId: { $ne: "b-1" },
          workflowConfigs: {
            $elemMatch: { workflow: "support", version: "1", configHash: { $ne: "c1" } },
          },
        },
        { session: SESSION, projection: { _id: 1 } },
      ],
    ]);
    expect(world.of(Collections.Builds, "find").map((call) => call.args)).toStrictEqual([
      [{ application: "desk" }, { session: SESSION }],
    ]);
    expect(world.of(Collections.Builds, "sort").map((call) => call.args)).toStrictEqual([
      [{ buildSequence: -1 }],
    ]);
    expect(world.of(Collections.Builds, "limit").map((call) => call.args)).toStrictEqual([[1]]);
    expect(world.of(Collections.Builds, "insertOne")[0]?.args).toStrictEqual([
      {
        ...{ _id: idOf("desk", "b-1"), application: "desk", buildId: "b-1" },
        ...{ snapshotHash: "h-1", buildSequence: 5, snapshotFormatVersion: 2 },
        registeredAt: NOW,
        workflowConfigs: [{ workflow: "support", version: "1", configHash: "c1" }],
      },
      { session: SESSION },
    ]);
    expect(registered).toStrictEqual({
      ...{ buildId: "b-1", snapshotHash: "h-1", buildSequence: 5 },
      ...{ isNew: true, drift: [] },
    });
  });

  it("starts the ranks at 1, and a build already registered keeps its rank and inserts nothing", async () => {
    const first = fakeWorld();
    expect((await first.store.registerBuild(registration)).buildSequence).toBe(1);

    const again = fakeWorld({
      [`${Collections.Builds}.findOne`]: [{ ...top, buildId: "b-1", buildSequence: 2 }],
    });
    const known = await again.store.registerBuild(registration);
    expect(known).toStrictEqual({
      ...{ buildId: "b-1", snapshotHash: "h-0", buildSequence: 2 },
      ...{ isNew: false, drift: [] },
    });
    expect(again.of(Collections.Builds, "insertOne")).toStrictEqual([]);
  });

  it("names a drift when another build holds the version under another config hash", async () => {
    const world = fakeWorld({ [`${Collections.Builds}.findOne`]: [null, { _id: "other" }] });

    expect((await world.store.registerBuild(registration)).drift).toStrictEqual([
      { workflow: "support", version: "1", configHash: "c1" },
    ]);
  });

  it("an activation moves a known build to the top rank + 1 in the session, an unknown one to nothing", async () => {
    const world = fakeWorld({
      [`${Collections.Builds}.findOne`]: [
        { ...top, buildId: "b-1" },
        { ...top, buildId: "b-1", buildSequence: 5 },
      ],
      [`${Collections.Builds}.find`]: [[top]],
    });

    expect(await world.store.activateBuild("desk", "b-1")).toStrictEqual({
      buildId: "b-1",
      snapshotHash: "h-0",
      buildSequence: 5,
    });
    expect(world.of(Collections.Builds, "findOne").map((call) => call.args)).toStrictEqual([
      [{ _id: idOf("desk", "b-1") }, { session: SESSION }],
      [{ _id: idOf("desk", "b-1") }, { session: SESSION }],
    ]);
    expect(world.of(Collections.Builds, "updateOne").map((call) => call.args)).toStrictEqual([
      [{ _id: idOf("desk", "b-1") }, { $set: { buildSequence: 5 } }, { session: SESSION }],
    ]);

    const unknown = fakeWorld();
    expect(await unknown.store.activateBuild("desk", "nobody")).toBeUndefined();
    expect(unknown.of(Collections.Builds, "updateOne")).toStrictEqual([]);
  });

  it("an activation whose build vanished before the read-back is undefined", async () => {
    const world = fakeWorld({
      [`${Collections.Builds}.findOne`]: [{ ...top, buildId: "b-1" }, null],
    });

    expect(await world.store.activateBuild("desk", "b-1")).toBeUndefined();
  });
});

describe("a rank drawn twice", () => {
  const duplicate = Object.assign(new Error("E11000"), { code: 11000 });
  const registration = {
    ...{ application: "desk", buildId: "b-1", snapshotHash: "h-1" },
    ...{ snapshotFormatVersion: 2, payload: "{}", workflowConfigs: {} },
  };

  const failing = (times: number, error: Error) => {
    let left = times;
    const world = fakeWorld();
    const store = new MongoBuildStore(
      {
        db: world.db,
        inTransaction: (work: (transaction: unknown) => Promise<unknown>) => {
          if (left > 0) {
            left -= 1;
            return Promise.reject(error);
          }
          return work({ db: world.db, session: SESSION });
        },
      } as never,
      { now: () => NOW },
    );
    return { store, attempts: () => times - left };
  };

  it("is drawn again after a duplicate key, up to ten tries, then the error is the caller's", async () => {
    const twice = failing(2, duplicate);
    expect((await twice.store.registerBuild(registration)).buildSequence).toBe(1);

    const nine = failing(9, duplicate);
    expect((await nine.store.registerBuild(registration)).buildSequence).toBe(1);

    const always = failing(50, duplicate);
    await expect(always.store.registerBuild(registration)).rejects.toBe(duplicate);
    expect(always.attempts()).toBe(10);
  });

  it("is never drawn again after any other error", async () => {
    const other = Object.assign(new Error("down"), { code: 6 });
    const once = failing(1, other);

    await expect(once.store.registerBuild(registration)).rejects.toBe(other);
    expect(once.attempts()).toBe(1);
  });
});

describe("the reads of the build store", () => {
  it("a beat needs its build, writes the instance once with an upsert, and answers the build's rank", async () => {
    const beat = {
      application: "desk",
      instanceId: "i-1",
      buildId: "b-1",
      snapshotHash: "h-1",
      at: 10,
    };
    const none = fakeWorld();
    await expect(none.store.heartbeatBuild(beat)).rejects.toThrow(
      "a build beats only after it registered",
    );
    expect(none.of(Collections.BuildInstances)).toStrictEqual([]);

    const world = fakeWorld({
      [`${Collections.Builds}.findOne`]: [
        { buildId: "b-1", snapshotHash: "h-1", buildSequence: 3 },
      ],
    });
    expect(await world.store.heartbeatBuild(beat)).toBe(3);
    expect(world.of(Collections.Builds, "findOne")[0]?.args).toStrictEqual([
      { _id: idOf("desk", "b-1") },
    ]);
    expect(world.of(Collections.BuildInstances, "updateOne")[0]?.args).toStrictEqual([
      { _id: idOf("desk", "i-1") },
      {
        $set: {
          ...{ application: "desk", instanceId: "i-1", buildId: "b-1" },
          ...{ snapshotHash: "h-1", beatAt: 10, isWorker: true },
        },
      },
      { upsert: true },
    ]);
  });

  it("a beat of an `Api` instance is written as no worker's (agbossjs/agboss#1614)", async () => {
    const world = fakeWorld({
      [`${Collections.Builds}.findOne`]: [
        { buildId: "b-1", snapshotHash: "h-1", buildSequence: 3 },
      ],
    });

    await world.store.heartbeatBuild({
      ...{ application: "desk", instanceId: "i-2", buildId: "b-1", snapshotHash: "h-1", at: 10 },
      isWorker: false,
    });

    expect(world.of(Collections.BuildInstances, "updateOne")[0]?.args[1]).toMatchObject({
      $set: { instanceId: "i-2", isWorker: false },
    });
  });

  it("an instance retires by its id", async () => {
    const world = fakeWorld();

    await world.store.retireInstance("desk", "i-1");

    expect(world.of(Collections.BuildInstances, "deleteOne")[0]?.args).toStrictEqual([
      { _id: idOf("desk", "i-1") },
    ]);
  });

  it("the builds of ended trees are forgotten by their ids in the session, the number removed told; of no tree nothing is sent", async () => {
    const world = fakeWorld({
      [`${Collections.ExecutionBuilds}.deleteMany`]: [{ deletedCount: 2 }],
    });

    expect(
      await world.store.forgetExecutionBuilds([
        { tenantId: "t", rootExecutionId: "r-1" },
        { tenantId: "t", rootExecutionId: "r-2" },
      ]),
    ).toBe(2);
    expect(world.of(Collections.ExecutionBuilds, "deleteMany")[0]?.args).toStrictEqual([
      { _id: { $in: [idOf("t", "r-1"), idOf("t", "r-2")] } },
      { session: SESSION },
    ]);

    const none = fakeWorld();
    expect(await none.store.forgetExecutionBuilds([])).toBe(0);
    expect(none.calls).toStrictEqual([]);
  });

  it("counts the live instances by build since the cutoff and lists their builds by rank", async () => {
    const world = fakeWorld({
      [`${Collections.BuildInstances}.aggregate`]: [[{ _id: "b-1", instances: 2 }]],
      [`${Collections.Builds}.find`]: [[{ buildId: "b-1", snapshotHash: "h-1", buildSequence: 3 }]],
    });

    expect(await world.store.liveBuilds("desk", 50)).toStrictEqual([
      { buildId: "b-1", snapshotHash: "h-1", buildSequence: 3, instances: 2 },
    ]);
    expect(world.of(Collections.BuildInstances, "aggregate")[0]?.args).toStrictEqual([
      [
        { $match: { application: "desk", beatAt: { $gte: 50 }, isWorker: { $ne: false } } },
        { $group: { _id: "$buildId", instances: { $sum: 1 } } },
      ],
    ]);
    expect(world.of(Collections.Builds, "find")[0]?.args).toStrictEqual([
      { application: "desk", buildId: { $in: ["b-1"] } },
    ]);
    expect(world.of(Collections.Builds, "sort")[0]?.args).toStrictEqual([{ buildSequence: 1 }]);
  });

  it("lists builds by rank and snapshots by hash, one application's only", async () => {
    const world = fakeWorld();

    await world.store.listBuilds("desk");
    await world.store.listSnapshots("desk");

    expect(world.of(Collections.Builds).map((call) => [call.method, call.args])).toStrictEqual([
      ["find", [{ application: "desk" }]],
      ["sort", [{ buildSequence: 1 }]],
    ]);
    expect(world.of(Collections.Snapshots).map((call) => [call.method, call.args])).toStrictEqual([
      ["find", [{ application: "desk" }]],
      ["sort", [{ snapshotHash: 1 }]],
    ]);
  });

  it("reads one build's rank and one snapshot by their ids", async () => {
    const world = fakeWorld();

    expect(await world.store.buildSequenceOf("desk", "b-1")).toBeUndefined();
    expect(await world.store.findSnapshot("desk", "h-1")).toBeUndefined();

    expect(world.of(Collections.Builds, "findOne")[0]?.args).toStrictEqual([
      { _id: idOf("desk", "b-1") },
    ]);
    expect(world.of(Collections.Snapshots, "findOne")[0]?.args).toStrictEqual([
      { _id: idOf("desk", "h-1") },
    ]);
  });
});

describe("the resting executions and the sweep", () => {
  it("a stranded page asks one more than its limit, past the keyset, in key order, and says where it ended", async () => {
    const row = (root: string) => ({
      ...{ tenantId: "t", rootExecutionId: root, latestBuildId: "b-1" },
      ...{ latestSnapshotHash: "h-1", latestBuildSequence: 1 },
    });
    const world = fakeWorld({
      [`${Collections.ExecutionBuilds}.aggregate`]: [[row("r1"), row("r2"), row("r3")]],
    });

    const page = await world.store.strandedRoots({
      ...{ application: "desk", liveSnapshotHashes: ["h-live"], highestLiveSequence: 7 },
      ...{ limit: 2, after: JSON.stringify(["t", "r0"]) },
    });

    expect(page.items.map((item) => item.rootExecutionId)).toStrictEqual(["r1", "r2"]);
    expect(page.next).toBe(JSON.stringify(["t", "r2"]));
    expect(world.of(Collections.ExecutionBuilds, "aggregate")[0]?.args).toStrictEqual([
      [
        {
          $match: {
            application: "desk",
            status: "paused",
            $or: [
              { latestSnapshotHash: { $nin: ["h-live"] } },
              { latestBuildSequence: { $gt: 7 } },
            ],
            $and: [
              {
                $or: [
                  { tenantId: { $gt: "t" } },
                  { tenantId: "t", rootExecutionId: { $gt: "r0" } },
                ],
              },
            ],
          },
        },
        { $sort: { tenantId: 1, rootExecutionId: 1 } },
        { $limit: 3 },
      ],
    ]);
  });

  it("a stranded page that holds no more than its limit has no next, and with no keyset no `$and`", async () => {
    const world = fakeWorld({
      [`${Collections.ExecutionBuilds}.aggregate`]: [
        [
          {
            ...{ tenantId: "t", rootExecutionId: "r1", latestBuildId: "b-1" },
            ...{ latestSnapshotHash: "h-1", latestBuildSequence: 1 },
          },
        ],
      ],
    });

    const page = await world.store.strandedRoots({
      ...{ application: "desk", liveSnapshotHashes: [], highestLiveSequence: 0, limit: 1 },
    });

    expect(Object.keys(page)).toStrictEqual(["items"]);
    const pipeline = world.of(Collections.ExecutionBuilds, "aggregate")[0]?.args[0] as {
      $match: Record<string, unknown>;
    }[];
    expect(Object.keys(pipeline[0]?.$match ?? {})).toStrictEqual(["application", "status", "$or"]);
  });

  it("counts what rests or runs by snapshot and status, in that order", async () => {
    const world = fakeWorld({
      [`${Collections.ExecutionBuilds}.aggregate`]: [
        [{ _id: { snapshotHash: "h-1", status: "paused" }, count: 2 }],
      ],
    });

    expect(await world.store.restingCounts("desk")).toStrictEqual([
      { snapshotHash: "h-1", status: "paused", count: 2 },
    ]);
    expect(world.of(Collections.ExecutionBuilds, "aggregate")[0]?.args).toStrictEqual([
      [
        { $match: { application: "desk", status: { $in: ["paused", "running"] } } },
        {
          $group: {
            _id: { snapshotHash: "$latestSnapshotHash", status: "$status" },
            count: { $sum: 1 },
          },
        },
        { $sort: { "_id.snapshotHash": 1, "_id.status": 1 } },
      ],
    ]);
  });

  it("a sweep writes every guard shard, names what lives, rests or is queued, and deletes the rest in the session", async () => {
    const world = fakeWorld({
      [`${Collections.BuildInstances}.distinct`]: [["h-live"]],
      [`${Collections.Builds}.distinct`]: [["h-new"]],
      [`${Collections.ExecutionBuilds}.aggregate`]: [[{ _id: "h-rest" }]],
      [`${Collections.ChildExecutionQueue}.distinct`]: [["h-queued", 5, null]],
      [`${Collections.RootExecutionQueue}.distinct`]: [["h-root", null]],
      [`${Collections.Snapshots}.deleteMany`]: [{ deletedCount: 4 }],
    });

    expect(await world.store.sweepSnapshots("desk", 1000)).toBe(4);

    const guards = world.of(Collections.BuildGuards, "updateOne");
    expect(guards.map((call) => call.args[0])).toStrictEqual(
      Array.from({ length: GUARD_SHARDS }, (_unused, shard) => ({ _id: idOf("desk", shard) })),
    );
    expect(guards[0]?.args.slice(1)).toStrictEqual([
      { $inc: { touches: 1 } },
      { upsert: true, session: SESSION },
    ]);
    expect(world.of(Collections.BuildInstances, "distinct")[0]?.args).toStrictEqual([
      "snapshotHash",
      { application: "desk", beatAt: { $gte: 1000 } },
      { session: SESSION },
    ]);
    expect(world.of(Collections.Builds, "distinct")[0]?.args).toStrictEqual([
      "snapshotHash",
      { application: "desk", registeredAt: { $gt: new Date(1000) } },
      { session: SESSION },
    ]);
    expect(world.of(Collections.ExecutionBuilds, "aggregate")[0]?.args).toStrictEqual([
      [
        { $match: { application: "desk", status: { $in: ["paused", "running"] } } },
        { $group: { _id: "$latestSnapshotHash" } },
      ],
      { session: SESSION },
    ]);
    expect(world.of(Collections.ChildExecutionQueue, "distinct")[0]?.args).toStrictEqual([
      "snapshotHash",
      { status: { $in: [ExecutionRecordStatus.Queued, ExecutionRecordStatus.Running] } },
      { session: SESSION },
    ]);
    expect(world.of(Collections.RootExecutionQueue, "distinct")[0]?.args).toStrictEqual([
      "snapshotHash",
      { status: { $in: [ExecutionRecordStatus.Queued, ExecutionRecordStatus.Running] } },
      { session: SESSION },
    ]);
    const swept = world.of(Collections.Snapshots, "deleteMany")[0]?.args as [
      { application: string; snapshotHash: { $nin: string[] } },
      unknown,
    ];
    expect(swept[0].snapshotHash.$nin.sort()).toStrictEqual([
      "h-live",
      "h-new",
      "h-queued",
      "h-rest",
      "h-root",
    ]);
    expect(swept[0].application).toBe("desk");
    expect(swept[1]).toStrictEqual({ session: SESSION });
  });

  it("a stranded page of limit 0 holds none and names no next, whatever rests", async () => {
    const world = fakeWorld({
      [`${Collections.ExecutionBuilds}.aggregate`]: [
        [
          {
            ...{ tenantId: "t", rootExecutionId: "r1", latestBuildId: "b-1" },
            ...{ latestSnapshotHash: "h-1", latestBuildSequence: 1 },
          },
        ],
      ],
    });

    const page = await world.store.strandedRoots({
      ...{ application: "desk", liveSnapshotHashes: [], highestLiveSequence: 0, limit: 0 },
    });

    expect(page).toStrictEqual({ items: [] });
  });

  it("an execution's unattested reason is read back only when it has one", async () => {
    const stored = (extra: Record<string, unknown>) => ({
      ...{ application: "desk", startedBuildId: "b-0", startedSnapshotHash: "h-0" },
      ...{ startedBuildSequence: 1, latestBuildId: "b-1", latestSnapshotHash: "h-1" },
      ...{ latestBuildSequence: 2 },
      ...extra,
    });
    const reasonOf = async (extra: Record<string, unknown>) => {
      const world = fakeWorld({ [`${Collections.ExecutionBuilds}.findOne`]: [stored(extra)] });
      return world.store.executionBuild("t", "r");
    };

    expect((await reasonOf({ unattestedReason: "no snapshot" }))?.unattestedReason).toBe(
      "no snapshot",
    );
    for (const none of [{ unattestedReason: null }, {}])
      expect("unattestedReason" in ((await reasonOf(none)) ?? {})).toBe(false);
  });
});
