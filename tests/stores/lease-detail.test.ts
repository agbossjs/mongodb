/**
 * agbossjs/agboss#1117, #1341d, #1471 on a recording fake (no server): the options a lease store's commands go out with — the
 * session of the transaction a mark runs in, the second take of a seed after a duplicate, the fence a reclaim raises — and the
 * actor a status transition keeps, replaced by the pseudonym of an anonymised one.
 */
import {
  InterruptMode,
  StatusTrigger,
  StoreClock,
  StoreTimeSource,
  ThreadStatus,
  type ActorKeyring,
  type ExecutionLease,
  type NewStatusTransition,
} from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { Collections, MongoExecutionLeaseRepository } from "../../src/index.js";
import { bindActorRing } from "../../src/stores/actors/actor-guard.js";
import { idOf, treeIdOf } from "../../src/stores/keys.js";
import { markStop } from "../../src/stores/lease-marks.js";
import { appendStatus } from "../../src/stores/status-log.js";
import { TestApplicationContext } from "../support/application-context.js";
import { recordingDb, SESSION, type RecordingDb } from "../support/recording-db.js";

const clock = new StoreClock(StoreTimeSource.Test, new VirtualClock());
const TREE = { tenantId: "t", rootExecutionId: "r" };
const at = new Date("2026-03-01T00:00:00.000Z");
const leaseDoc = (token: number) => ({
  ...{ token, holderInstanceId: "instance-1", expiresAt: new Date(9_000_000_000_000) },
  released: false,
});
const repositoryOn = (world: RecordingDb) =>
  new MongoExecutionLeaseRepository(
    world.connection as never,
    clock,
    new TestApplicationContext("instance-1"),
  );

describe("a mark's update", () => {
  const stopped = async (session: boolean) => {
    const world = recordingDb();
    await markStop(
      { db: world.db as never, ...(session ? { session: SESSION as never } : {}) },
      TREE,
      InterruptMode.Immediate,
      { clock },
    );
    return world.of(Collections.TreeFences, "findOneAndUpdate")[0]?.args[2];
  };

  it("goes out in the transaction's session when it runs in one, upserting, answering the document as it was", async () => {
    expect(await stopped(true)).toStrictEqual({
      upsert: true,
      returnDocument: "before",
      session: SESSION,
    });
  });

  it("goes out with no session outside a transaction", async () => {
    expect(await stopped(false)).toStrictEqual({ upsert: true, returnDocument: "before" });
  });
});

describe("a take of a tree's lease", () => {
  it("is tried on a takeable lease, then as the first lease with an upsert, then once more on the seed a duplicate means", async () => {
    const duplicate = Object.assign(new Error("E11000"), { code: 11000 });
    const world = recordingDb({
      [`${Collections.ExecutionLeases}.findOneAndUpdate`]: [null, duplicate, leaseDoc(1)],
    });

    const lease = await repositoryOn(world).acquire("t", "r", 1000 as never);

    expect(lease?.token).toBe(1);
    expect(
      world.of(Collections.ExecutionLeases, "findOneAndUpdate").map((call) => call.args[2]),
    ).toStrictEqual([
      { returnDocument: "after" },
      { upsert: true, returnDocument: "after" },
      { returnDocument: "after" },
    ]);
  });
});

describe("a reclaim of a lease", () => {
  it("raises the tree's fence to the new token in the same session, only for a tree an Immediate pause or a hold fences", async () => {
    const world = recordingDb({
      [`${Collections.ExecutionLeases}.findOneAndUpdate`]: [leaseDoc(5)],
    });
    const held: ExecutionLease = {
      ...{ tenantId: "t", rootExecutionId: "r", holderInstanceId: "instance-1" },
      ...{ token: 4, expiresAt: new Date(9_000_000_000_000), remaining: 1000 as never },
    };

    const lease = await repositoryOn(world).reclaim(held, 1000 as never);

    expect(lease?.token).toBe(5);
    const [fence] = world.of(Collections.TreeFences, "updateOne");
    expect((fence?.args[0] as { _id: string })._id).toBe(treeIdOf("t", "r"));
    expect(fence?.args[2]).toStrictEqual({ session: SESSION });
  });
});

describe("the actor of a status transition", () => {
  const transition = (extra: Partial<NewStatusTransition> = {}): NewStatusTransition => ({
    ...{ tenantId: "t", threadId: "th", toStatus: ThreadStatus.Paused },
    ...{ trigger: StatusTrigger.Pause },
    ...extra,
  });
  const written = (world: RecordingDb): Record<string, unknown> =>
    world.of(Collections.ThreadStatusTransitions, "insertOne")[0]?.args[0] as Record<
      string,
      unknown
    >;

  it("is kept with its ids, after the guard has seen it", async () => {
    const world = recordingDb();

    await appendStatus(world.db as never, SESSION as never, transition({ actor: "alice" }), at);

    expect(written(world)).toMatchObject({
      _id: idOf("t", "th", 1),
      actor: "alice",
      actorIds: ["alice"],
      seq: 1,
      fromStatus: null,
      toStatus: ThreadStatus.Paused,
      at,
    });
    expect(world.of(Collections.ActorMarkers, "updateOne")).toHaveLength(1);
  });

  it("is replaced by the pseudonym of an anonymised actor, never written back raw", async () => {
    const world = recordingDb({
      [`${Collections.ActorRewrites}.findOne`]: [{ _id: "x" }, null],
      [`${Collections.ActorRewrites}.find`]: [
        [{ lookupHash: "h:alice", pseudonym: "anon:1", anonymiseOrgId: false }],
      ],
    });
    bindActorRing(
      { db: world.db } as never,
      {
        keyChecks: () => ["kc"],
        lookupHashesOf: (_tenant: string, id: string) => [`h:${id}`],
        orgPseudonymOf: () => "anon-org",
      } as unknown as ActorKeyring,
    );

    await appendStatus(world.db as never, SESSION as never, transition({ actor: "alice" }), at);

    expect(written(world)).toMatchObject({ actor: "anon:1", actorIds: ["anon:1"] });
  });

  it("is absent from a transition that has none, which the guard never sees", async () => {
    const world = recordingDb();

    await appendStatus(world.db as never, SESSION as never, transition(), at);

    expect("actor" in written(world)).toBe(false);
    expect("actorIds" in written(world)).toBe(false);
    expect(world.of(Collections.ActorMarkers)).toStrictEqual([]);
    expect(world.of(Collections.ActorRewrites)).toStrictEqual([]);
  });
});
