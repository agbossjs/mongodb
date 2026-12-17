import {
  ExecutionHistoryStatus,
  ExecutionSteerStatus,
  type ExecutionHistoryRecord,
  type ExecutionSteerEntry,
} from "@agboss/core";
import { StoreError } from "@agboss/core/stores";
import type { Db } from "mongodb";
import { beforeEach, describe, expect, it } from "vitest";
import { Collections, MongoExecutionHistoryRepository } from "../../src/index.js";
import { bindActorRing } from "../../src/stores/actors/actor-guard.js";
import { recordedHistorySteer } from "../../src/stores/history/history-steers.js";
import { idOf } from "../../src/stores/keys.js";
import { emptyAll, testDatabase } from "../support/database.js";
import { connectionTo } from "../support/stores.js";
import historyJson from "./history-record.json" with { type: "json" };

/**
 * agbossjs/agboss#1529 on a real MongoDB: an execution's operator directives beside its history record — never in its
 * text — so a save keeps them by its own pipeline and a compaction never touches them; their actors in `actorIds`; a
 * merge by `steerId` in one transaction, run again when another write lands between its read and its write; none for an
 * unknown execution, no document made.
 */
const database = testDatabase();
beforeEach(() => emptyAll(database.url()));
const connection = () => connectionTo(database.url());

const recordOf = (
  executionId: string,
  status = ExecutionHistoryStatus.Finished,
  fields: Partial<ExecutionHistoryRecord> = {},
): ExecutionHistoryRecord => {
  const rest: Record<string, unknown> = { ...historyJson };
  Reflect.deleteProperty(rest, "endedAt");
  return {
    ...rest,
    executionId,
    rootExecutionId: executionId,
    tenantId: "acme",
    status,
    startedAt: "2026-01-05T09:00:00.000Z",
    ...(status === ExecutionHistoryStatus.Running ? {} : { endedAt: "2026-01-05T09:00:05.000Z" }),
    feedback: [],
    anomalies: [],
    retrievals: [],
    ...fields,
  } as never;
};

const pendingOf = (steerId: string, actorId = "ops-lead"): ExecutionSteerEntry => ({
  steerId,
  status: ExecutionSteerStatus.Pending,
  actor: { id: actorId },
  targetAgent: undefined,
  createdAt: "2026-01-05T09:00:01.000Z",
});

/** `db` whose history collection runs `between` after each of its reads answered. */
function afterFirstRead(db: Db, between: () => Promise<void>): Db {
  return new Proxy(db, {
    get(target, property, receiver) {
      if (property !== "collection") return Reflect.get(target, property, receiver) as unknown;
      return (name: string) => {
        const collection = target.collection(name);
        if (name !== Collections.ExecutionHistory) return collection;
        return new Proxy(collection, {
          get(inner, key, innerReceiver) {
            if (key !== "findOne") return Reflect.get(inner, key, innerReceiver) as unknown;
            return async (...args: Parameters<typeof inner.findOne>) => {
              const found = await inner.findOne(...args);
              await between();
              return found;
            };
          },
        });
      };
    },
  });
}

const rawOf = async (db: Db, executionId: string) =>
  db.collection<{ _id: string } & Record<string, unknown>>(Collections.ExecutionHistory).findOne({
    _id: idOf("acme", executionId),
  });

describe("the directives on the history document", () => {
  it("are subdocuments of their defined fields beside the record's text; their actors are in actorIds, kept by a save", async () => {
    const mongo = connection();
    const history = new MongoExecutionHistoryRepository(mongo);
    await history.save(recordOf("e1", ExecutionHistoryStatus.Running));
    await history.recordSteer("acme", "e1", pendingOf("s-1"));
    await history.recordSteer("acme", "e1", pendingOf("s-2", "second-lead"));

    const steered = await rawOf(mongo.db, "e1");
    expect(steered?.steers).toEqual([
      {
        steerId: "s-1",
        status: "pending",
        actor: { id: "ops-lead" },
        createdAt: "2026-01-05T09:00:01.000Z",
      },
      {
        steerId: "s-2",
        status: "pending",
        actor: { id: "second-lead" },
        createdAt: "2026-01-05T09:00:01.000Z",
      },
    ]);
    expect(String(steered?.record)).not.toContain("steers");
    expect(steered?.actorIds).toEqual(expect.arrayContaining(["ops-lead", "second-lead"]));

    await history.save(recordOf("e1"));
    const saved = await rawOf(mongo.db, "e1");
    expect(saved?.steers).toEqual(steered?.steers);
    expect(new Set(saved?.actorIds as string[]).size).toBe((saved?.actorIds as string[]).length);
    expect([...(saved?.actorIds as string[])].sort()).toEqual(
      [...(steered?.actorIds as string[])].sort(),
    );
  });

  it("a new document takes the record's own directives; a document with directives keeps its own over the record's", async () => {
    const mongo = connection();
    const history = new MongoExecutionHistoryRepository(mongo);
    const given = [pendingOf("given", "given-lead")];
    await history.save(recordOf("e1", ExecutionHistoryStatus.Running, { steers: given }));
    expect((await history.findByTenantIdAndExecutionId("acme", "e1"))?.steers).toEqual([
      {
        steerId: "given",
        status: "pending",
        actor: { id: "given-lead" },
        createdAt: "2026-01-05T09:00:01.000Z",
      },
    ]);
    expect((await rawOf(mongo.db, "e1"))?.actorIds).toContain("given-lead");

    await history.save(
      recordOf("e1", ExecutionHistoryStatus.Finished, { steers: [pendingOf("other")] }),
    );
    expect(
      (await history.findByTenantIdAndExecutionId("acme", "e1"))?.steers?.map((s) => s.steerId),
    ).toEqual(["given"]);
    await history.save(recordOf("e2"));
    expect((await rawOf(mongo.db, "e2"))?.steers).toBeUndefined();
    expect(
      Object.keys((await history.findByTenantIdAndExecutionId("acme", "e2")) ?? {}),
    ).not.toContain("steers");
  });

  it("an unknown execution gets none and no document; a directive field of another shape is unreadable", async () => {
    const mongo = connection();
    const history = new MongoExecutionHistoryRepository(mongo);
    expect(await history.recordSteer("acme", "missing", pendingOf("s-1"))).toBe(false);
    expect(await mongo.db.collection(Collections.ExecutionHistory).countDocuments()).toBe(0);

    await history.save(recordOf("e1"));
    await mongo.db
      .collection<{ _id: string }>(Collections.ExecutionHistory)
      .updateOne({ _id: idOf("acme", "e1") }, { $set: { steers: [{ steerId: 7 }] } });
    for (const read of [
      () => history.findByTenantIdAndExecutionId("acme", "e1"),
      () => history.recordSteer("acme", "e1", pendingOf("s-1")),
    ]) {
      const error: unknown = await read().then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(StoreError.UnreadableRecord);
      expect(error).toMatchObject({ record: "execution history steers" });
      expect(String((error as { ids: unknown }).ids)).toContain("e1");
    }
  });

  it("a merge writes its own document only; settlements with no recording fields store none of them", async () => {
    const mongo = connection();
    const history = new MongoExecutionHistoryRepository(mongo);
    await history.save(recordOf("e1"));
    await history.save(recordOf("e2"));
    const settled = (status: ExecutionSteerStatus): ExecutionSteerEntry => ({
      steerId: "s-1",
      status,
      settledAt: "2026-01-05T09:00:02.000Z",
    });

    await history.recordSteer("acme", "e2", settled(ExecutionSteerStatus.Consumed));
    await history.recordSteer("acme", "e2", settled(ExecutionSteerStatus.Superseded));

    expect((await rawOf(mongo.db, "e1"))?.steers).toBeUndefined();
    expect((await rawOf(mongo.db, "e2"))?.steers).toEqual([
      { steerId: "s-1", status: "consumed", settledAt: "2026-01-05T09:00:02.000Z" },
    ]);
    expect((await history.findByTenantIdAndExecutionId("acme", "e2"))?.steers).toEqual([
      settled(ExecutionSteerStatus.Consumed),
    ]);
  });
});

describe("the directives guarded (#1471)", () => {
  it("a directive by an anonymised actor is written with its pseudonym, in the entry and in actorIds", async () => {
    const mongo = connection();
    bindActorRing(mongo, {
      lookupHashesOf: (_tenant: string, id: string) => [`h(${id})`],
      keyChecks: () => ["k1"],
    } as never);
    await mongo.db.collection(Collections.ActorRewrites).insertOne({
      tenantId: "acme",
      lookupHash: "h(ops-lead)",
      pseudonym: "anon:ops",
      anonymiseOrgId: false,
      keyChecks: ["k1"],
    });
    const history = new MongoExecutionHistoryRepository(mongo);
    await history.save(recordOf("e1", ExecutionHistoryStatus.Running));

    await history.recordSteer("acme", "e1", pendingOf("s-1"));

    const raw = await rawOf(mongo.db, "e1");
    expect(raw?.steers).toEqual([expect.objectContaining({ actor: { id: "anon:ops" } })]);
    expect(raw?.actorIds).toContain("anon:ops");
    expect(raw?.actorIds).not.toContain("ops-lead");
  });
});

describe("the directives raced", () => {
  it("a save between a merge's read and its write: the merge runs again, the save's record and the directive both kept", async () => {
    const mongo = connection();
    const other = new MongoExecutionHistoryRepository(connection());
    const history = new MongoExecutionHistoryRepository(mongo);
    await history.save(recordOf("e1", ExecutionHistoryStatus.Running));
    await history.recordSteer("acme", "e1", pendingOf("s-0"));
    let attempts = 0;
    let isDone = false;
    // the merge's read answers, then the other instance's save lands, then the merge writes
    const between = async () => {
      if (isDone) return;
      isDone = true;
      await other.save(recordOf("e1", ExecutionHistoryStatus.Paused));
    };
    await mongo.inTransaction(({ db, session }) => {
      attempts += 1;
      return recordedHistorySteer(
        { db: afterFirstRead(db, between), session },
        { _id: idOf("acme", "e1"), tenantId: "acme" },
        pendingOf("s-1"),
      );
    });

    expect(attempts).toBe(2);
    const read = await history.findByTenantIdAndExecutionId("acme", "e1");
    expect(read?.status).toBe(ExecutionHistoryStatus.Paused);
    expect(read?.steers?.map((one) => one.steerId)).toEqual(["s-0", "s-1"]);
  });

  it("merges from two instances at once, and a compaction among them: every directive kept, settled ones never moved", async () => {
    const one = new MongoExecutionHistoryRepository(connection());
    const two = new MongoExecutionHistoryRepository(connection());
    await one.save(recordOf("e1"));
    const writes = Array.from({ length: 12 }, (_, at) => {
      const store = at % 2 === 0 ? one : two;
      const steerId = `s-${String(at % 6)}`;
      return at < 6
        ? store.recordSteer("acme", "e1", pendingOf(steerId))
        : store.recordSteer("acme", "e1", {
            steerId,
            status: ExecutionSteerStatus.Consumed,
            settledAt: "2026-01-05T09:00:02.000Z",
          });
    });
    const [compacted] = await Promise.all([
      one.compactPayloadsBefore(new Date("2027-01-01T00:00:00.000Z")),
      ...writes,
    ]);

    expect(compacted).toBe(1);
    const read = await two.findByTenantIdAndExecutionId("acme", "e1");
    expect(read?.payloadCompacted).toBe(true);
    expect(read?.steers).toHaveLength(6);
    for (const steer of read?.steers ?? [])
      expect(steer).toEqual({
        steerId: steer.steerId,
        status: ExecutionSteerStatus.Consumed,
        settledAt: "2026-01-05T09:00:02.000Z",
        actor: { id: "ops-lead" },
        createdAt: "2026-01-05T09:00:01.000Z",
      });
  });
});
