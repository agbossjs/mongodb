/**
 * agbossjs/agboss#1213: what the pause documents say and refuse — the times a record holds, the
 * fields a document keeps over its record's, the texts that are no JSON (named by their ids), the
 * step that two instances make at once, a paused run's own reads and deletes.
 */
import { PauseStatus, type PauseRecord } from "@agboss/core";
import { PauseNoticeKind } from "@agboss/core/stores";
import { VirtualClock } from "@agboss/core/testing";
import { MongoServerError, type Db } from "mongodb";
import { beforeEach, describe, expect, it } from "vitest";
import { Collections, MongoConnection, MongoPausedExecutionRepository } from "../../src/index.js";
import { idOf } from "../../src/stores/keys.js";
import { fieldsOf } from "../../src/stores/paused/pause-documents.js";
import { findOrCreatePause, insertPause } from "../../src/stores/paused/pause-inserts.js";
import { mailboxesOf } from "../../src/stores/paused/pause-mailboxes.js";
import { emptyAll, testDatabase } from "../support/database.js";
import { NINE, pauseOf, seenNow } from "../support/pauses.js";
import { connectionTo } from "../support/stores.js";

const database = testDatabase();

beforeEach(() => emptyAll(database.url()));

const storeOn = () =>
  new MongoPausedExecutionRepository(connectionTo(database.url()), new VirtualClock());
const dbOf = (): Db => connectionTo(database.url()).db;
const pauses = () => dbOf().collection(Collections.Pauses);
interface PausedRow {
  _id: string;
  runId: string;
  run: string;
  workflowVersion: string;
  configHash: string;
}
describe("agbossjs/agboss#1213: the times a record holds", () => {
  it("a deadline and a close time are BSON Dates in the fields, null when absent", () => {
    expect(fieldsOf(pauseOf("p"))).toMatchObject({
      expiresAt: null,
      remindAt: null,
      resolvedAt: null,
    });
    expect(
      fieldsOf({ ...pauseOf("p"), expiresAt: NINE, remindAt: NINE, resolvedAt: NINE }),
    ).toMatchObject({ expiresAt: NINE, remindAt: NINE, resolvedAt: NINE });
  });

  it.each(["resolvedAt", "expiresAt", "remindAt", "askedAt"] as const)(
    "an Invalid Date in %s is refused by its name when the fields are made",
    (field) => {
      expect(() => fieldsOf({ ...pauseOf("p"), [field]: new Date(Number.NaN) })).toThrowError(
        expect.objectContaining({
          name: "StoreError.UnreadableRecord",
          message: expect.stringContaining(field),
        }),
      );
    },
  );

  it("a replacement with an asked time that is no time is refused before it is inserted; a pause with no origin has no asked-at column", async () => {
    const connection = connectionTo(database.url());
    const session = connection.client.startSession();
    try {
      await expect(
        insertPause(connection.db, session, {
          ...pauseOf("r"),
          reassignedFrom: "p",
          askedAt: new Date(Number.NaN),
        }),
      ).rejects.toThrowError(expect.objectContaining({ name: "StoreError.UnreadableRecord" }));
      await insertPause(connection.db, session, pauseOf("plain"));
    } finally {
      await session.endSession();
    }

    const stored = await pauses().findOne({ pauseId: "plain" });
    expect(stored).not.toBeNull();
    expect(Object.keys(stored ?? {})).not.toContain("askedAt");
    expect(await pauses().countDocuments({ pauseId: "r" })).toBe(0);
  });
});

describe("agbossjs/agboss#1213: the fields a document keeps over its record's", () => {
  it("a document of schema version 1, with no deadline fields, reads the record's own", async () => {
    const deadline = new Date("2026-01-06T09:00:00.000Z");
    await storeOn().findOrCreateByStepKey({
      ...pauseOf("p"),
      expiresAt: deadline,
      remindAt: deadline,
    });
    await pauses().updateOne(
      { pauseId: "p" },
      { $unset: { expiresAt: "", remindAt: "", expiryBound: "" } },
    );

    const read = await storeOn().findByTenantIdAndPauseId("default", "p");

    expect(read).toMatchObject({ expiresAt: deadline, remindAt: deadline });
  });

  it("a pending pause has no closing text, stored or after a deadline change", async () => {
    const store = storeOn();
    await store.findOrCreateByStepKey({
      ...pauseOf("p"),
      expiresAt: new Date("2026-01-06T09:00:00.000Z"),
    });
    expect((await pauses().findOne({ pauseId: "p" }))?.closing).toBeNull();

    await store.changeTimeoutByTenantIdAndPauseId(
      "default",
      "p",
      {
        expiresAt: new Date("2026-01-07T09:00:00.000Z"),
        previousExpiresAt: new Date("2026-01-06T09:00:00.000Z"),
        seen: await seenNow(store, "p"),
      },
      NINE,
      { listeners: [] },
    );

    expect((await pauses().findOne({ pauseId: "p" }))?.closing).toBeNull();
  });

  it("a deadline taken away is a null field the scans' indexes skip, and reads back as none", async () => {
    const store = storeOn();
    await store.findOrCreateByStepKey({
      ...pauseOf("p"),
      expiresAt: new Date("2026-01-06T09:00:00.000Z"),
      remindAt: new Date("2026-01-06T08:00:00.000Z"),
    });

    const changed = await store.changeTimeoutByTenantIdAndPauseId(
      "default",
      "p",
      {
        previousExpiresAt: new Date("2026-01-06T09:00:00.000Z"),
        seen: await seenNow(store, "p"),
      },
      NINE,
      { listeners: [] },
    );

    expect(Object.keys(changed ?? {})).not.toContain("expiresAt");
    expect(await pauses().findOne({ pauseId: "p" })).toMatchObject({
      expiresAt: null,
      remindAt: null,
    });
    const read = await store.findByTenantIdAndPauseId("default", "p");
    expect(Object.keys(read ?? {})).not.toContain("expiresAt");
    expect(Object.keys(read ?? {})).not.toContain("remindAt");
  });
});

describe("agbossjs/agboss#1213: a text that is no JSON names its row by its ids", () => {
  const unreadable = (ids: string) =>
    `a stored pause is not readable (${ids}): the text is not valid JSON`;

  it.each(["record", "closing"] as const)("a pause's %s", async (field) => {
    await storeOn().findOrCreateByStepKey(pauseOf("p"));
    await pauses().updateOne(
      { pauseId: "p" },
      { $set: { status: PauseStatus.Cancelled, closing: "{}", record: "{}", [field]: "{nope" } },
    );

    await expect(storeOn().findByTenantIdAndPauseId("default", "p")).rejects.toThrowError(
      unreadable("pauseId p, rootExecutionId run-1"),
    );
  });

  it("a paused run, by its thread and run", async () => {
    await dbOf()
      .collection<PausedRow>(Collections.PausedExecutions)
      .insertOne({
        _id: idOf("default", "t1"),
        runId: "r1",
        run: "{nope",
        workflowVersion: "1",
        configHash: "h",
      });

    await expect(storeOn().findByTenantIdAndThreadId("default", "t1")).rejects.toThrowError(
      "a stored paused run is not readable (threadId t1, runId r1): the text is not valid JSON",
    );
  });
});

describe("agbossjs/agboss#1213: the pause of a step that two instances make at once", () => {
  /** `connection` whose transactions' first pauses upsert fails with `error`. */
  function upsertFailing(connection: MongoConnection, error: Error): MongoConnection {
    let failed = false;
    const wrapped = (db: Db): Db =>
      new Proxy(db, {
        get(target, property) {
          if (property === "collection")
            return (name: string) => {
              const collection = target.collection(name);
              if (name !== Collections.Pauses) return collection;
              return new Proxy(collection, {
                get(inner, member) {
                  if (member === "updateOne" && !failed)
                    return () => {
                      failed = true;
                      return Promise.reject(error);
                    };
                  const value: unknown = Reflect.get(inner, member);
                  return typeof value === "function"
                    ? (...args: unknown[]): unknown => Reflect.apply(value, inner, args)
                    : value;
                },
              });
            };
          const member: unknown = Reflect.get(target, property);
          return typeof member === "function"
            ? (...args: unknown[]): unknown => Reflect.apply(member, target, args)
            : member;
        },
      });
    return new Proxy(connection, {
      get(target, property) {
        if (property === "inTransaction")
          return (work: Parameters<MongoConnection["inTransaction"]>[0]) =>
            target.inTransaction(({ db, session }) => work({ db: wrapped(db), session }));
        const member: unknown = Reflect.get(target, property);
        return typeof member === "function"
          ? (...args: unknown[]): unknown => Reflect.apply(member, target, args)
          : member;
      },
    });
  }

  const duplicate = new MongoServerError({ message: "E11000 duplicate key", code: 11000 });

  it("the loser of a duplicate key reads the pause the winner made", async () => {
    await storeOn().findOrCreateByStepKey(pauseOf("winner"));
    const loser: PauseRecord = { ...pauseOf("loser"), stepKey: pauseOf("winner").stepKey };

    const made = await findOrCreatePause(
      upsertFailing(connectionTo(database.url()), duplicate),
      loser,
    );

    expect(made.pauseId).toBe("winner");
  });

  it("any other failure of the write is the caller's", async () => {
    const down = new MongoServerError({ message: "not primary", code: 10107 });

    await expect(
      findOrCreatePause(upsertFailing(connectionTo(database.url()), down), pauseOf("p")),
    ).rejects.toBe(down);
  });
});

describe("agbossjs/agboss#1213: the paused run and the pause's own reads", () => {
  it("deleting one thread's paused run leaves another's", async () => {
    const store = storeOn();
    const db = dbOf();
    for (const thread of ["t2", "t1"])
      await db.collection<PausedRow>(Collections.PausedExecutions).insertOne({
        _id: idOf("default", thread),
        runId: "r",
        run: "{}",
        workflowVersion: "1",
        configHash: "h",
      });

    await store.deleteByTenantIdAndThreadId("default", "t1");

    expect(await db.collection<PausedRow>(Collections.PausedExecutions).distinct("_id")).toEqual([
      idOf("default", "t2"),
    ]);
  });

  it("a notice with a fact that is not text writes no such field", async () => {
    const store = storeOn();
    await store.findOrCreateByStepKey(pauseOf("p"));
    await store.markSentByTenantIdAndPauseId("default", "p", { listeners: ["audit"] });

    await store.noticeOnceByTenantIdAndPauseId(
      "default",
      "p",
      PauseNoticeKind.TimeoutChanged,
      { expiresAt: undefined, previousExpiresAt: new Date("2026-01-05T09:00:00.000Z") },
      NINE,
      { listeners: ["audit"] },
    );

    const box = await mailboxesOf(dbOf()).findOne({ pauseId: "p" });
    expect(Object.keys(box?.notices[1] ?? {}).sort()).toEqual([
      "kind",
      "previousExpiresAt",
      "seq",
      "writtenAt",
    ]);
  });

  it("a store whose deployment does not answer has a ping that rejects", async () => {
    const connection = new MongoConnection({
      url: "mongodb://127.0.0.1:1/?replicaSet=rs0&serverSelectionTimeoutMS=200",
    });
    try {
      await expect(
        new MongoPausedExecutionRepository(connection, new VirtualClock()).ping(),
      ).rejects.toThrowError(/ECONNREFUSED|Server selection timed out/);
    } finally {
      await connection.onDestroy();
    }
  });
});
