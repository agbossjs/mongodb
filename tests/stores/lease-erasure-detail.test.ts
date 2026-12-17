/**
 * agbossjs/agboss#1469, #1471, #1458 on a recording fake (no server): what the lease store sends for the erasure state it holds
 * and for the hold it raises — which job commands an opening sends, the unknown outcome of a lost reply named by its operation,
 * the duplicate claim read as taken, the second take of a seed, and the data map the lease store erases by.
 */
import {
  ErasureKind,
  ErasureStatus,
  HoldReason,
  StatusTrigger,
  StoreClock,
  StoreTimeSource,
  ThreadStatus,
  type ErasureOpen,
  type NewStatusTransition,
} from "@agboss/core";
import { StoreError } from "@agboss/core/stores";
import { VirtualClock } from "@agboss/core/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Collections, MongoExecutionLeaseRepository } from "../../src/index.js";
import { TestApplicationContext } from "../support/application-context.js";
import { recordingDb, SESSION, type RecordingDb } from "../support/recording-db.js";

const statusWritten = vi.hoisted(() => vi.fn());

vi.mock("../../src/stores/status-log.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/stores/status-log.js")>()),
  appendStatus: statusWritten,
}));

beforeEach(() => {
  statusWritten.mockClear();
});

const clock = new StoreClock(StoreTimeSource.Test, new VirtualClock());
const repositoryOn = (world: RecordingDb) =>
  new MongoExecutionLeaseRepository(
    world.connection as never,
    clock,
    new TestApplicationContext("instance-1"),
  );
const down = Object.assign(new Error("connection reset"), { code: 6 });
const TENANT = { kind: ErasureKind.Tenant, tenantId: "t" } as const;
const OWNER = { kind: ErasureKind.Owner, tenantId: "t", ownerId: "o" } as const;
const open = (extra: Partial<ErasureOpen> = {}): ErasureOpen => ({
  ...{ jobId: "job-1", selector: TENANT, options: "{}" },
  ...extra,
});
const rewrite = (lookupHash: string, keyChecks: string[]) => ({
  ...{ lookupHash, pseudonym: `p-${lookupHash}`, anonymiseOrgId: false },
  keyChecks,
});
const TRANSITION: NewStatusTransition = {
  tenantId: "t",
  threadId: "th",
  toStatus: ThreadStatus.Paused,
  trigger: StatusTrigger.Pause,
};
const TREE = { tenantId: "t", rootExecutionId: "r" };

describe("opening an erasure", () => {
  it("ends a tenant's unfinished actor jobs first, and no other scope's", async () => {
    const tenant = recordingDb();
    await repositoryOn(tenant).openErasure(open());
    expect(tenant.of(Collections.ErasureJobs, "updateMany")).toHaveLength(1);
    expect(tenant.calls[0]?.method).toBe("updateMany");

    const owner = recordingDb();
    await repositoryOn(owner).openErasure(open({ selector: OWNER }));
    expect(owner.of(Collections.ErasureJobs, "updateMany")).toStrictEqual([]);
  });

  it("stamps the job with the store's time", async () => {
    const world = recordingDb();

    const job = await repositoryOn(world).openErasure(open());

    expect(job.createdAt).toBe(clock.now().getTime());
  });

  it("checks an actor request against the keys its first rewrite holds, then records every rewrite, in one transaction", async () => {
    const world = recordingDb();
    const actor = {
      sealedActorId: "seal",
      rewrites: [rewrite("h1", ["k1"]), rewrite("h2", ["k2"])],
    };

    await repositoryOn(world).openErasure(
      open({
        selector: { kind: ErasureKind.Actor, tenantId: "t", lookupHash: "h1" },
        actor: actor as never,
      }),
    );

    expect(world.of(Collections.ActorRewrites, "findOne")[0]?.args).toStrictEqual([
      { tenantId: "t", keyChecks: { $nin: ["k1"] } },
      { session: SESSION, projection: { _id: 1 } },
    ]);
    expect(world.of(Collections.ActorRewrites, "updateOne")).toHaveLength(2);
    const order = world.calls.map((call) => call.collection);
    expect(order.indexOf(Collections.ActorRewrites)).toBeLessThan(
      order.indexOf(Collections.ErasureJobs),
    );
    expect(order.lastIndexOf(Collections.ActorRewrites)).toBeGreaterThan(
      order.indexOf(Collections.ErasureJobs),
    );
  });

  it("touches the rewrite table for no request that names no actor", async () => {
    const world = recordingDb();

    await repositoryOn(world).openErasure(open());

    expect(world.of(Collections.ActorRewrites)).toStrictEqual([]);
  });
});

describe("what the lease store reads of the erasure state", () => {
  it("answers a rewrite by its hashes and a job by its id, and lists the unfinished ones", async () => {
    const world = recordingDb({
      [`${Collections.ActorRewrites}.findOne`]: [
        { lookupHash: "h1", pseudonym: "p", anonymiseOrgId: false, keyChecks: [] },
      ],
      [`${Collections.ErasureJobs}.findOne`]: [
        {
          ...{ _id: "job-1", tenantId: "t", kind: ErasureKind.Tenant, ownerId: null },
          ...{ threadId: null, actorHash: null, sealedActorId: null },
          ...{ status: ErasureStatus.Blocked, options: "{}", state: "{}", createdAt: 5, epoch: 0 },
        },
      ],
      [`${Collections.ErasureJobs}.find`]: [[]],
    });
    const store = repositoryOn(world);

    expect((await store.actorRewriteOf("t", ["h1"]))?.pseudonym).toBe("p");
    expect((await store.erasureJobOf("job-1"))?.jobId).toBe("job-1");
    expect(await store.unfinishedErasures(3)).toStrictEqual([]);
    expect(world.of(Collections.ErasureJobs, "limit")[0]?.args).toStrictEqual([3]);
  });
});

describe("a lost reply of the erasure state", () => {
  it("is an unknown outcome naming the claim of a job", async () => {
    const world = recordingDb({ [`${Collections.ErasureJobs}.findOneAndUpdate`]: [down] });

    await expect(repositoryOn(world).claimErasure("job-1", 1000 as never)).rejects.toMatchObject({
      operation: "claimErasure",
    });
  });

  it("is an unknown outcome naming the save of a job's state", async () => {
    const world = recordingDb({ [`${Collections.ErasureJobs}.updateOne`]: [down] });
    const job = { jobId: "job-1", epoch: 1 } as never;

    await expect(
      repositoryOn(world).saveErasureState(
        job,
        { status: ErasureStatus.Erasing, state: "{}" },
        1000 as never,
      ),
    ).rejects.toMatchObject({ operation: "saveErasureState" });
  });
});

describe("the hold's writes", () => {
  it("a lift's latch is a single command whose lost reply is an unknown outcome naming it", async () => {
    const world = recordingDb({ [`${Collections.TreeFences}.findOneAndUpdate`]: [down] });

    await expect(repositoryOn(world).latchHoldLift(TREE as never)).rejects.toMatchObject({
      operation: "latchHoldLift",
    });
  });

  it("a clear without a history document is a single command whose lost reply is an unknown outcome naming it", async () => {
    const world = recordingDb({ [`${Collections.TreeFences}.updateOne`]: [down] });

    await expect(repositoryOn(world).clearFrameworkHold(TREE as never)).rejects.toMatchObject({
      operation: "clearFrameworkHold",
    });
  });

  it("a clear with a history document runs in a transaction and writes it with the store's clock", async () => {
    const world = recordingDb();

    await repositoryOn(world).clearFrameworkHold(TREE, TRANSITION);

    expect(world.of(Collections.TreeFences, "updateOne")[0]?.args[2]).toStrictEqual({
      session: SESSION,
    });
    expect(statusWritten).toHaveBeenCalledWith(world.db, SESSION, TRANSITION, clock.now());
  });

  it("a raise writes its history document with the store's clock, in the transaction it ran in", async () => {
    const world = recordingDb({
      [`${Collections.ExecutionLeases}.findOneAndUpdate`]: [{ token: 3 }],
      [`${Collections.TreeFences}.findOne`]: [
        null,
        { holdReason: HoldReason.CheckpointUnreadable, heldAt: 1, holdEpoch: 1 },
      ],
    });

    await repositoryOn(world).raiseFrameworkHold(
      TREE,
      { reason: HoldReason.CheckpointUnreadable },
      TRANSITION,
    );

    expect(statusWritten).toHaveBeenCalledWith(world.db, SESSION, TRANSITION, clock.now());
  });

  it("lists the held trees of the store's database", async () => {
    const world = recordingDb();

    expect(await repositoryOn(world).listFrameworkHolds({ limit: 4 })).toStrictEqual({ items: [] });
    expect(world.of(Collections.TreeFences, "limit")[0]?.args).toStrictEqual([5]);
  });
});

describe("the claim of an execution id", () => {
  const identity = { tenantId: "t", executionId: "e-1", rootExecutionId: "r" } as never;

  it("is false for an id that is there already: a duplicate key is not a failure", async () => {
    const world = recordingDb({
      [`${Collections.ExecutionIds}.insertOne`]: [
        Object.assign(new Error("E11000"), { code: 11000 }),
      ],
    });

    expect(await repositoryOn(world).claimExecutionId(identity)).toBe(false);
  });

  it("is an unknown outcome for any other error: the reply was lost, the claim may have been written", async () => {
    const world = recordingDb({ [`${Collections.ExecutionIds}.insertOne`]: [down] });

    await expect(repositoryOn(world).claimExecutionId(identity)).rejects.toBeInstanceOf(
      StoreError.OutcomeUnknown,
    );
  });
});

describe("the data map the lease store erases by", () => {
  it("is its own without the thread owners, which the finish of the job removes after every store", async () => {
    const world = recordingDb();
    const target = {
      scope: TENANT,
      keys: () => Promise.resolve({ roots: [] }),
    } as never;

    await repositoryOn(world).eraseData(target);

    const touched = new Set(world.calls.map((call) => call.collection));
    expect(touched.size).toBeGreaterThan(0);
    expect(touched.has(Collections.ThreadOwners)).toBe(false);
  });
});
