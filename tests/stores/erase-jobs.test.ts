/**
 * agbossjs/agboss#1469, #1471 on a recording fake (no server): the commands of the durable erasure jobs and their blocks —
 * the open (the job and, for a scope, its block, or the unfinished job of the same selector), the lease, the save, the finish
 * that releases the block and the thread owners, and the cancel that wins only in phase 1.
 */
import { ErasureKind, ErasureStatus, type ErasureOpen, type ErasureSelector } from "@agboss/core";
import { selectorKeyOf } from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import { Collections } from "../../src/index.js";
import {
  cancelledJob,
  claimedJob,
  finishedJob,
  jobById,
  openedJob,
  savedJobState,
  unfinishedJobs,
  UNFINISHED,
} from "../../src/stores/erasure/erasure-jobs.js";
import { jobOf } from "../../src/stores/erasure/erasure-job-documents.js";
import { recordingDb, SESSION } from "../support/recording-db.js";

const row = (extra: Record<string, unknown> = {}) => ({
  ...{ _id: "job-1", tenantId: "t", kind: ErasureKind.Tenant, ownerId: null, threadId: null },
  ...{ actorHash: null, sealedActorId: null, status: ErasureStatus.Blocked, options: "{}" },
  ...{ state: "{}", createdAt: 5, epoch: 2 },
  ...extra,
});
const TENANT: ErasureSelector = { kind: ErasureKind.Tenant, tenantId: "t" };
const OWNER: ErasureSelector = { kind: ErasureKind.Owner, tenantId: "t", ownerId: "o" };
const THREAD: ErasureSelector = { kind: ErasureKind.Thread, tenantId: "t", threadId: "th" };
const ACTOR: ErasureSelector = { kind: ErasureKind.Actor, tenantId: "t", lookupHash: "h1" };
const open = (selector: ErasureSelector, extra: Partial<ErasureOpen> = {}): ErasureOpen => ({
  ...{ jobId: "job-1", selector, options: "{}" },
  ...extra,
});

describe("opening an erasure", () => {
  it("returns the unfinished job of the same selector, written nothing", async () => {
    const world = recordingDb({
      [`${Collections.ErasureJobs}.findOne`]: [row({ _id: "old", status: ErasureStatus.Erasing })],
    });

    const job = await openedJob(world.db as never, SESSION as never, open(TENANT), 9);

    expect(job.jobId).toBe("old");
    expect(world.of(Collections.ErasureJobs, "findOne")[0]?.args).toStrictEqual([
      { selectorKey: selectorKeyOf(TENANT), ...UNFINISHED },
      { session: SESSION },
    ]);
    expect(world.of(Collections.ErasureJobs, "insertOne")).toStrictEqual([]);
  });

  it("looks an actor's job up under every hash of its ring, the key may have rotated", async () => {
    const world = recordingDb();

    await openedJob(
      world.db as never,
      SESSION as never,
      open(ACTOR, {
        actor: {
          sealedActorId: "seal",
          rewrites: [
            { lookupHash: "h1", pseudonym: "p", anonymiseOrgId: false, keyChecks: [] },
            { lookupHash: "h2", pseudonym: "p", anonymiseOrgId: false, keyChecks: [] },
          ],
        } as never,
      }),
      9,
    );

    expect(world.of(Collections.ErasureJobs, "findOne")[0]?.args[0]).toStrictEqual({
      tenantId: "t",
      kind: ErasureKind.Actor,
      actorHash: { $in: ["h1", "h2"] },
      ...UNFINISHED,
    });
  });

  it("inserts a scope's job in phase 1 with its block, in the session, and says what it holds", async () => {
    const world = recordingDb();

    const job = await openedJob(world.db as never, SESSION as never, open(OWNER), 9);

    expect(world.of(Collections.ErasureJobs, "insertOne")[0]?.args).toStrictEqual([
      {
        ...{ _id: "job-1", tenantId: "t", kind: ErasureKind.Owner },
        ...{ selectorKey: selectorKeyOf(OWNER), ownerId: "o", threadId: null, actorHash: null },
        ...{ sealedActorId: null, status: ErasureStatus.Blocked, options: "{}", state: "{}" },
        ...{ createdAt: 9, epoch: 0, leaseUntil: 0 },
      },
      { session: SESSION },
    ]);
    expect(world.of(Collections.ErasureBlocks, "insertOne")[0]?.args).toStrictEqual([
      { _id: "job-1", tenantId: "t", kind: ErasureKind.Owner, ownerId: "o", threadId: "" },
      { session: SESSION },
    ]);
    expect(job).toMatchObject({ jobId: "job-1", status: ErasureStatus.Blocked, createdAt: 9 });
  });

  it("blocks a thread by its thread and a tenant by neither, the key it lacks empty in the block", async () => {
    const thread = recordingDb();
    await openedJob(thread.db as never, SESSION as never, open(THREAD), 9);
    expect(thread.of(Collections.ErasureBlocks, "insertOne")[0]?.args[0]).toStrictEqual({
      _id: "job-1",
      tenantId: "t",
      kind: ErasureKind.Thread,
      ownerId: "",
      threadId: "th",
    });

    const tenant = recordingDb();
    await openedJob(tenant.db as never, SESSION as never, open(TENANT), 9);
    expect(tenant.of(Collections.ErasureBlocks, "insertOne")[0]?.args[0]).toMatchObject({
      ownerId: "",
      threadId: "",
    });
  });

  it("starts an actor's job in phase 2 with its seal, and blocks nothing", async () => {
    const world = recordingDb();

    const job = await openedJob(
      world.db as never,
      SESSION as never,
      open(ACTOR, { actor: { sealedActorId: "seal", rewrites: [] } as never }),
      9,
    );

    expect(world.of(Collections.ErasureJobs, "insertOne")[0]?.args[0]).toMatchObject({
      status: ErasureStatus.Erasing,
      sealedActorId: "seal",
      actorHash: "h1",
      ownerId: null,
      threadId: null,
    });
    expect(world.of(Collections.ErasureBlocks)).toStrictEqual([]);
    expect(job.status).toBe(ErasureStatus.Erasing);
  });
});

describe("reading jobs", () => {
  it("reads one by its id, or none", async () => {
    const world = recordingDb({ [`${Collections.ErasureJobs}.findOne`]: [row(), null] });

    expect((await jobById(world.db as never, "job-1"))?.jobId).toBe("job-1");
    expect(await jobById(world.db as never, "nobody")).toBeUndefined();
    expect(world.of(Collections.ErasureJobs, "findOne").map((call) => call.args)).toStrictEqual([
      [{ _id: "job-1" }],
      [{ _id: "nobody" }],
    ]);
  });

  it("lists the unfinished ones, oldest first, as many as asked for", async () => {
    const world = recordingDb({
      [`${Collections.ErasureJobs}.find`]: [[row(), row({ _id: "j2" })]],
    });

    expect((await unfinishedJobs(world.db as never, 7)).map((job) => job.jobId)).toStrictEqual([
      "job-1",
      "j2",
    ]);
    expect(world.of(Collections.ErasureJobs).map((call) => [call.method, call.args])).toStrictEqual(
      [
        ["find", [UNFINISHED]],
        ["sort", [{ createdAt: 1, _id: 1 }]],
        ["limit", [7]],
      ],
    );
  });
});

describe("the runner's lease and progress", () => {
  it("is taken when the previous lease is over, the epoch raised", async () => {
    const world = recordingDb({
      [`${Collections.ErasureJobs}.findOneAndUpdate`]: [row({ epoch: 3 }), null],
    });

    expect((await claimedJob(world.db as never, "job-1", { now: 100, duration: 30 }))?.epoch).toBe(
      3,
    );
    expect(
      await claimedJob(world.db as never, "job-1", { now: 100, duration: 30 }),
    ).toBeUndefined();
    expect(world.of(Collections.ErasureJobs, "findOneAndUpdate")[0]?.args).toStrictEqual([
      { _id: "job-1", ...UNFINISHED, leaseUntil: { $lte: 100 } },
      { $inc: { epoch: 1 }, $set: { leaseUntil: 130 } },
      { returnDocument: "after" },
    ]);
  });

  it("is saved under the runner's epoch and a live lease, and says whether it was", async () => {
    const world = recordingDb({
      [`${Collections.ErasureJobs}.updateOne`]: [{ matchedCount: 1 }, { matchedCount: 0 }],
    });
    const job = jobOf(row());
    const next = { status: ErasureStatus.Erasing, state: '{"a":1}' };

    expect(await savedJobState(world.db as never, job, next, { now: 100, duration: 30 })).toBe(
      true,
    );
    expect(await savedJobState(world.db as never, job, next, { now: 100, duration: 30 })).toBe(
      false,
    );
    expect(world.of(Collections.ErasureJobs, "updateOne")[0]?.args).toStrictEqual([
      { _id: "job-1", epoch: 2, ...UNFINISHED, leaseUntil: { $gt: 100 } },
      { $set: { status: ErasureStatus.Erasing, state: '{"a":1}', leaseUntil: 130 } },
    ]);
  });
});

describe("finishing a job", () => {
  const finish = async (selector: ErasureSelector, script: Record<string, unknown[]> = {}) => {
    const world = recordingDb(script);
    const job = jobOf(
      row({
        kind: selector.kind,
        ownerId: "ownerId" in selector ? selector.ownerId : null,
        threadId: "threadId" in selector ? selector.threadId : null,
        actorHash: "lookupHash" in selector ? selector.lookupHash : null,
      }),
    );
    return {
      world,
      job,
      done: await finishedJob(world.db as never, SESSION as never, job, "report"),
    };
  };

  it("completes it under the runner's epoch, wipes the seal, releases the block, and removes a tenant's thread owners", async () => {
    const { world, done } = await finish(TENANT);

    expect(done).toBe(true);
    expect(world.of(Collections.ErasureJobs, "updateOne")[0]?.args).toStrictEqual([
      { _id: "job-1", epoch: 2, ...UNFINISHED },
      {
        $set: {
          status: ErasureStatus.Completed,
          state: "report",
          leaseUntil: 0,
          sealedActorId: null,
        },
      },
      { session: SESSION },
    ]);
    expect(world.of(Collections.ErasureBlocks, "deleteOne")[0]?.args).toStrictEqual([
      { _id: "job-1" },
      { session: SESSION },
    ]);
    expect(world.of(Collections.ThreadOwners, "deleteMany")[0]?.args).toStrictEqual([
      { tenantId: "t" },
      { session: SESSION },
    ]);
  });

  it("removes an owner's thread owners by the owner, a thread's by the thread, an actor's none", async () => {
    expect(
      (await finish(OWNER)).world.of(Collections.ThreadOwners, "deleteMany")[0]?.args[0],
    ).toStrictEqual({ tenantId: "t", owner: "o" });
    expect(
      (await finish(THREAD)).world.of(Collections.ThreadOwners, "deleteMany")[0]?.args[0],
    ).toStrictEqual({ tenantId: "t", threadId: "th" });
    expect((await finish(ACTOR)).world.of(Collections.ThreadOwners)).toStrictEqual([]);
  });

  it("is false for a runner whose epoch is no longer the job's, and touches nothing else", async () => {
    const { world, done } = await finish(TENANT, {
      [`${Collections.ErasureJobs}.updateOne`]: [{ matchedCount: 0 }],
    });

    expect(done).toBe(false);
    expect(world.of(Collections.ErasureBlocks)).toStrictEqual([]);
    expect(world.of(Collections.ThreadOwners)).toStrictEqual([]);
  });
});

describe("calling a request off", () => {
  it("wins in phase 1: the job cancelled, its seal wiped, the epoch raised, the block released, and the job told", async () => {
    const world = recordingDb({
      [`${Collections.ErasureJobs}.findOne`]: [row({ status: ErasureStatus.Cancelled })],
    });

    const outcome = await cancelledJob(world.db as never, SESSION as never, "job-1");

    expect(outcome).toMatchObject({ kind: "cancelled", job: { jobId: "job-1" } });
    expect(world.of(Collections.ErasureJobs, "updateOne")[0]?.args).toStrictEqual([
      { _id: "job-1", status: ErasureStatus.Blocked },
      {
        $set: { status: ErasureStatus.Cancelled, leaseUntil: 0, sealedActorId: null },
        $inc: { epoch: 1 },
      },
      { session: SESSION },
    ]);
    expect(world.of(Collections.ErasureBlocks, "deleteOne")[0]?.args).toStrictEqual([
      { _id: "job-1" },
      { session: SESSION },
    ]);
    expect(world.of(Collections.ErasureJobs, "findOne")[0]?.args).toStrictEqual([
      { _id: "job-1" },
      { session: SESSION },
    ]);
  });

  it("loses in phase 2: the block stays and the status that refused is told; an unknown job is unknown", async () => {
    const lost = recordingDb({
      [`${Collections.ErasureJobs}.updateOne`]: [{ matchedCount: 0 }],
      [`${Collections.ErasureJobs}.findOne`]: [row({ status: ErasureStatus.Erasing })],
    });
    expect(await cancelledJob(lost.db as never, SESSION as never, "job-1")).toStrictEqual({
      kind: "refused",
      status: ErasureStatus.Erasing,
    });
    expect(lost.of(Collections.ErasureBlocks)).toStrictEqual([]);

    const none = recordingDb({ [`${Collections.ErasureJobs}.updateOne`]: [{ matchedCount: 0 }] });
    expect(await cancelledJob(none.db as never, SESSION as never, "nobody")).toStrictEqual({
      kind: "unknown",
    });
  });
});
