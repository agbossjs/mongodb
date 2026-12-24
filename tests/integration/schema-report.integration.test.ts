/**
 * agbossjs/agboss#1624, #1617 (ADR-0044) — what `inspectSchema` says of a database, read and never changed: a new one is
 * `uninitialized`, a migrated one `current` with its steps and their safety, one a step behind `stop-required` (a collection
 * the previous build does not know) with the step pending, a newer one `too-new`, one with a collection gone or
 * no version document `incomplete`, another baseline `incompatible`; the live leases and instances are counted.
 */
import { MongoClient, type Db } from "mongodb";
import { afterAll, describe, expect, it } from "vitest";
import { Collections, migrateMongodb } from "../../src/index.js";
import { inspectedMongoSchema } from "../../src/connection/schema-report.js";
import { SCHEMA_VERSION } from "../../src/connection/schema-version.js";
import { MongoDriver } from "../../src/driver.js";
import { dropDatabase } from "../support/database.js";
import { freshDatabaseName, REPLICA_SET_URL } from "../support/server.js";

const made: string[] = [];
afterAll(async () => {
  for (const database of made) await dropDatabase(database);
});

/** `work` on a plain client of `database`. */
async function onDatabase<T>(database: string, work: (db: Db) => Promise<T>): Promise<T> {
  const client = new MongoClient(REPLICA_SET_URL);
  try {
    return await work(client.db(database));
  } finally {
    await client.close();
  }
}

/** A migrated database. */
async function migrated(): Promise<string> {
  const database = freshDatabaseName();
  made.push(database);
  await migrateMongodb({ url: REPLICA_SET_URL, database });
  return database;
}

const setVersion = (database: string, set: Record<string, unknown>) =>
  onDatabase(database, (db) =>
    db
      .collection<{ _id: string }>(Collections.SchemaVersion)
      .updateOne({ _id: "agboss" }, { $set: set }),
  );

const reportOf = (database: string) => onDatabase(database, (db) => inspectedMongoSchema(db));

describe("inspectedMongoSchema", () => {
  it("a database with nothing in it is uninitialized, and stays so: the read creates nothing", async () => {
    const database = freshDatabaseName();
    made.push(database);

    const report = await reportOf(database);

    expect(report).toMatchObject({
      backend: "mongodb",
      appliedVersion: 0,
      expectedVersion: SCHEMA_VERSION,
      rollout: "uninitialized",
      liveLeases: 0,
      liveInstances: 0,
    });
    expect(report.target).toBe(`mongodb (database ${database})`);
    expect(await onDatabase(database, (db) => db.listCollections().toArray())).toHaveLength(0);
  });

  it("a migrated database is current: every step applied with its safety, none pending", async () => {
    const report = await reportOf(await migrated());

    expect(report.rollout).toBe("current");
    expect(report.appliedVersion).toBe(SCHEMA_VERSION);
    expect(report.pending).toEqual([]);
    expect(report.applied.map((step) => [step.version, step.name, step.safety])).toEqual([
      [1, "baseline_0_1_2", "stop-required"],
      [2, "pauses_by_pause_id", "online-safe"],
<<<<<<< HEAD
      [3, "root_execution_queue", "online-safe"],
      [4, "execution_streams", "stop-required"],
=======
      [3, "root_execution_queue", "stop-required"],
>>>>>>> mg4-root-queue-014
    ]);
    expect(report.baseline).toBe("baseline_0_1_2");
  });

  it("a database a step behind says what that step needs: a stop, for a collection the build before does not know", async () => {
    const database = await migrated();
    await setVersion(database, { version: SCHEMA_VERSION - 1 });

    const report = await reportOf(database);

<<<<<<< HEAD
    expect(report.rollout).toBe("online-safe");
    expect(report.pending.map((step) => step.name)).toEqual(["execution_streams"]);
    expect(report.pending.map((step) => step.minReaderVersion)).toEqual([2]);
=======
    expect(report.rollout).toBe("stop-required");
    expect(report.pending.map((step) => step.name)).toEqual(["root_execution_queue"]);
    expect(report.pending.map((step) => step.minReaderVersion)).toEqual([SCHEMA_VERSION]);
>>>>>>> mg4-root-queue-014
  });

  it("a database a newer package migrated is too-new", async () => {
    const database = await migrated();
    await setVersion(database, { version: SCHEMA_VERSION + 1 });

    expect((await reportOf(database)).rollout).toBe("too-new");
  });

  it("a database of another baseline is incompatible", async () => {
    const database = await migrated();
    await setVersion(database, { baseline: "baseline_0_1_1" });

    expect((await reportOf(database)).rollout).toBe("incompatible");
  });

  it("a collection gone at this version, or collections with no version document, is incomplete", async () => {
    const gone = await migrated();
    await onDatabase(gone, (db) => db.collection(Collections.Threads).drop());
    const unversioned = await migrated();
    await onDatabase(unversioned, (db) => db.collection(Collections.SchemaVersion).drop());

    expect((await reportOf(gone)).rollout).toBe("incomplete");
    expect((await reportOf(unversioned)).rollout).toBe("incomplete");
  });

  it("the live leases and the instances whose beat is recent are counted", async () => {
    const database = await migrated();
    await onDatabase(database, async (db) => {
      await db.collection<{ _id: string }>(Collections.ExecutionLeases).insertOne({
        _id: "lease-1",
        holderInstanceId: "instance-1",
        expiresAt: new Date(Date.now() + 3_600_000),
        ...{ released: false, finished: false, superseded: false },
      } as never);
      const beats = db.collection<{ _id: string }>(Collections.BuildInstances);
      await beats.insertOne({ _id: "alive", beatAt: Date.now() } as never);
      await beats.insertOne({ _id: "dead", beatAt: Date.now() - 3_600_000 } as never);
    });

    expect(await reportOf(database)).toMatchObject({ liveLeases: 1, liveInstances: 1 });
  });
});

describe("the driver's inspectSchema and a dry run", () => {
  it("a MongoDriver reads the schema on its settings and a dry run lists the pending steps without applying them", async () => {
    const database = await migrated();
    await setVersion(database, { version: SCHEMA_VERSION - 1 });
    const driver = MongoDriver({ url: { variable: "X" } as never, database });
    const resolved = { kind: "mongodb", url: { reveal: () => REPLICA_SET_URL }, database } as never;

    const report = await driver.inspectSchema?.(resolved);
    const dry = await driver.migrate?.(resolved, { allowLiveLeases: false, dryRun: true });

<<<<<<< HEAD
    expect(report?.rollout).toBe("online-safe");
    expect(dry).toEqual({ applied: ["execution_streams"] });
=======
    expect(report?.rollout).toBe("stop-required");
    expect(dry).toEqual({ applied: ["root_execution_queue"] });
>>>>>>> mg4-root-queue-014
    expect((await reportOf(database)).appliedVersion).toBe(SCHEMA_VERSION - 1);
  });
});
