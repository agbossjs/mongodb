/**
 * agbossjs/agboss#1529 on a real MongoDB: an operator's pending directive on the tree's fence document. What the
 * document keeps (no `null` for an absent field, the owner and thread only where it has none), the status-history
 * document a steer appends, the refusals in Decision 46's order with nothing written, and the reads of a document an
 * erasure cleared or another version wrote.
 */
import {
  ErasureInProgressError,
  ErasureKind,
  ExecutionError,
  HoldReason,
  InterruptMode,
  StatusTrigger,
  StoreClock,
  StoreTimeSource,
  ThreadStatus,
  type SteerRecording,
} from "@agboss/core";
import { StoreError } from "@agboss/core/stores";
import { beforeEach, describe, expect, it } from "vitest";
import { Collections, MongoExecutionLeaseRepository } from "../../src/index.js";
import { treeIdOf } from "../../src/stores/keys.js";
import { appendStatus } from "../../src/stores/status-log.js";
import { HandClock } from "../contracts/lease-races.js";
import { instanceConnection } from "../contracts/mongodb-store.js";
import { TestApplicationContext } from "../support/application-context.js";
import { emptyAll, testDatabase } from "../support/database.js";

const database = testDatabase();
beforeEach(() => emptyAll(database.url()));

const TREE = { tenantId: "default", rootExecutionId: "root-1" };

const recordingOf = (steerId: string, extra: Partial<SteerRecording> = {}): SteerRecording => ({
  steer: { steerId, maskedInstruction: `do ${steerId}`, createdAt: "2026-12-13T10:00:00.000Z" },
  ownerId: "owner-1",
  transition: {
    tenantId: "default",
    threadId: "thread-1",
    actor: "ops",
    reason: `steer ${steerId}`,
  },
  ...extra,
});

async function world() {
  const connection = await instanceConnection(database, "instance-1");
  const leases = new MongoExecutionLeaseRepository(
    connection,
    new StoreClock(StoreTimeSource.Test, new HandClock()),
    new TestApplicationContext("instance-1"),
  );
  const fences = connection.db.collection<{ _id: string } & Record<string, unknown>>(
    Collections.TreeFences,
  );
  const transitions = connection.db.collection(Collections.ThreadStatusTransitions);
  return { connection, leases, fences, transitions };
}

describe("recordSteer: the fence document and the status history", () => {
  it("keeps the directive's defined fields only, the steer's owner and thread on a new document, null for no owner", async () => {
    const { leases, fences } = await world();
    await leases.recordSteer(TREE, {
      ...recordingOf("s-1"),
      steer: { ...recordingOf("s-1").steer, targetAgent: undefined, sealedInstruction: undefined },
    });
    await leases.recordSteer(
      { ...TREE, rootExecutionId: "root-2" },
      {
        ...recordingOf("s-2"),
        ownerId: undefined,
      },
    );

    const first = await fences.findOne({ _id: treeIdOf("default", "root-1") });
    expect(first).toMatchObject({
      tenantId: "default",
      rootExecutionId: "root-1",
      ownerId: "owner-1",
      threadId: "thread-1",
      pendingSteer: {
        steerId: "s-1",
        maskedInstruction: "do s-1",
        createdAt: "2026-12-13T10:00:00.000Z",
      },
    });
    expect(Object.keys(first?.pendingSteer as object).sort()).toEqual([
      "createdAt",
      "maskedInstruction",
      "steerId",
    ]);
    const second = await fences.findOne({ _id: treeIdOf("default", "root-2") });
    expect(second?.ownerId).toBeNull();
    expect(second?.threadId).toBe("thread-1");
  });

  it("never replaces the keys a document has, and a second steer replaces only the directive", async () => {
    const { leases, fences } = await world();
    await leases.claimExecutionId({
      executionId: "root-1",
      tenantId: "default",
      ownerId: "owner-0",
      threadId: "thread-0",
    });
    await leases.recordSteer(TREE, recordingOf("s-1"));
    await leases.recordSteer(TREE, { ...recordingOf("s-2"), ownerId: "owner-9" });

    expect(await fences.findOne({ _id: treeIdOf("default", "root-1") })).toMatchObject({
      ownerId: "owner-0",
      threadId: "thread-0",
      pendingSteer: { steerId: "s-2" },
    });
  });

  it("appends a steer document every time, the thread's last status kept — running for a thread with none", async () => {
    const { connection, leases, transitions } = await world();
    await leases.recordSteer(TREE, recordingOf("s-1"));
    const session = connection.client.startSession();
    try {
      await session.withTransaction(() =>
        appendStatus(
          connection.db,
          session,
          {
            tenantId: "default",
            threadId: "thread-1",
            toStatus: ThreadStatus.Paused,
            trigger: StatusTrigger.Ask,
          },
          new Date("2026-12-13T10:00:01.000Z"),
        ),
      );
    } finally {
      await session.endSession();
    }
    await leases.recordSteer(TREE, recordingOf("s-2"));
    await leases.recordSteer(TREE, recordingOf("s-3"));

    const rows = await transitions.find({ threadId: "thread-1" }).sort({ seq: 1 }).toArray();
    expect(
      rows.map((row): unknown[] => [
        row.seq,
        row.fromStatus,
        row.toStatus,
        row.trigger,
        row.reason,
      ]),
    ).toEqual([
      [1, null, ThreadStatus.Running, StatusTrigger.Steer, "steer s-1"],
      [2, ThreadStatus.Running, ThreadStatus.Paused, StatusTrigger.Ask, undefined],
      [3, ThreadStatus.Paused, ThreadStatus.Paused, StatusTrigger.Steer, "steer s-2"],
      [4, ThreadStatus.Paused, ThreadStatus.Paused, StatusTrigger.Steer, "steer s-3"],
    ]);
    expect(rows[0]).toMatchObject({ actor: "ops", actorIds: ["ops"] });
  });
});

describe("recordSteer: the refusals, in order, with nothing written", () => {
  /** Neither a fence document nor a status document was written by the refused call. */
  async function nothingWritten(
    run: () => Promise<unknown>,
    error: abstract new (...args: never[]) => Error,
  ) {
    const { fences, transitions } = await world();
    const before = await fences.find().toArray();
    const rows = await transitions.countDocuments();
    await expect(run()).rejects.toBeInstanceOf(error);
    expect(await fences.find().toArray()).toEqual(before);
    expect(await transitions.countDocuments()).toBe(rows);
  }

  it("erased beats an erasure's block; a block beats a cancel; a cancel beats a hold", async () => {
    const { leases } = await world();
    await leases.requestCancel(TREE);
    await leases.raiseFrameworkHold(TREE, { reason: HoldReason.CheckpointUnreadable });
    await nothingWritten(
      () => leases.recordSteer(TREE, recordingOf("a")),
      ExecutionError.AlreadyTerminal,
    );
    await leases.openErasure({
      jobId: "job-1",
      selector: { kind: ErasureKind.Thread, tenantId: "default", threadId: "thread-1" },
      options: "{}",
    });
    await nothingWritten(() => leases.recordSteer(TREE, recordingOf("b")), ErasureInProgressError);
    await leases.markErased(TREE);
    await nothingWritten(() => leases.recordSteer(TREE, recordingOf("c")), ExecutionError.Erased);
    await expect(leases.recordSteer(TREE, recordingOf("c"))).rejects.toMatchObject({
      scopeKey: "steer",
      tenantId: "default",
      leaseExecutionId: "root-1",
      rootExecutionId: "root-1",
      token: 0,
      effect: "recordSteer",
    });
  });

  it("a stop of either mode refuses as stopped, a cancel as cancelled; a held tree is Held", async () => {
    const { leases } = await world();
    const stopped = { ...TREE, rootExecutionId: "stopped" };
    await leases.requestStop(stopped, InterruptMode.Immediate);
    await expect(leases.recordSteer(stopped, recordingOf("s"))).rejects.toThrow(/being stopped/u);
    const cancelled = { ...TREE, rootExecutionId: "cancelled" };
    await leases.requestCancel(cancelled);
    await expect(leases.recordSteer(cancelled, recordingOf("c"))).rejects.toThrow(
      /being cancelled/u,
    );
    const held = { ...TREE, rootExecutionId: "held" };
    await leases.raiseFrameworkHold(held, { reason: HoldReason.NoCompatibleBuild });
    await nothingWritten(() => leases.recordSteer(held, recordingOf("h")), ExecutionError.Held);
    await expect(leases.recordSteer(held, recordingOf("h"))).rejects.toThrow(
      "the execution is held by the framework: lift the hold before steering it",
    );
    await leases.clearFrameworkHold(held);
    expect((await leases.recordSteer(held, recordingOf("h"))).superseded).toBeUndefined();
  });

  it("a tenant's erasure blocks every tree of the tenant, another tenant's none", async () => {
    const { leases } = await world();
    await leases.openErasure({
      jobId: "job-t",
      selector: { kind: ErasureKind.Tenant, tenantId: "default" },
      options: "{}",
    });
    await nothingWritten(() => leases.recordSteer(TREE, recordingOf("t")), ErasureInProgressError);
    const other = { tenantId: "acme", rootExecutionId: "root-1" };
    await leases.recordSteer(other, {
      ...recordingOf("o"),
      transition: { ...recordingOf("o").transition, tenantId: "acme" },
    });
    expect((await leases.pendingSteerOf(other))?.steerId).toBe("o");
  });
});

/** `run` rejects with `StoreError.UnreadableRecord` naming `record` and the tree's ids. */
async function unreadableAs(run: () => Promise<unknown>, record: string): Promise<void> {
  const error: unknown = await run().then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(StoreError.UnreadableRecord);
  expect(error).toMatchObject({ record });
  expect(String((error as { ids: unknown }).ids)).toContain("default");
  expect(String((error as { ids: unknown }).ids)).toContain("root-1");
}

describe("the directive read back", () => {
  it("a replay is by the tree's own directive: another tree's claim by the same key is none of this one's", async () => {
    const { leases } = await world();
    const other = { ...TREE, rootExecutionId: "root-0" };
    await leases.recordSteer(other, recordingOf("s-1"));
    await leases.claimSteer(other, "s-1", "call");
    await leases.recordSteer(TREE, recordingOf("s-1"));
    await leases.claimSteer(TREE, "s-1", "another");

    expect(await leases.claimSteer(TREE, "s-1", "call")).toBeUndefined();
    expect(await leases.claimSteer(other, "s-1", "call")).toMatchObject({ isFirst: false });
  });

  it("a claim and a clear whose reply is lost are StoreError.OutcomeUnknown named after them", async () => {
    const { leases } = await world();
    const broken = Object.create(TREE, {
      tenantId: {
        get(): string {
          throw new Error("unreadable");
        },
      },
    }) as typeof TREE;

    await expect(leases.claimSteer(broken, "s-1", "call")).rejects.toMatchObject({
      operation: "claimSteer",
    });
    await expect(leases.clearSteer(broken, "s-1")).rejects.toMatchObject({
      operation: "clearSteer",
    });
  });

  it("a directive an erasure's clear nulled reads as none, is claimed and cleared by nobody", async () => {
    const { leases, fences } = await world();
    await leases.recordSteer(TREE, recordingOf("s-1"));
    await fences.updateOne(
      { _id: treeIdOf("default", "root-1") },
      { $set: { pendingSteer: null } },
    );

    expect(await leases.pendingSteerOf(TREE)).toBeUndefined();
    expect(await leases.claimSteer(TREE, "s-1", "call")).toBeUndefined();
    expect(await leases.clearSteer(TREE, "s-1")).toBeUndefined();
  });

  it("a directive of another shape is StoreError.UnreadableRecord, for the read, a claim and a clear", async () => {
    const { leases, fences } = await world();
    await leases.recordSteer(TREE, recordingOf("s-1"));
    await fences.updateOne(
      { _id: treeIdOf("default", "root-1") },
      { $set: { "pendingSteer.actor": "ops" } },
    );

    for (const read of [
      () => leases.pendingSteerOf(TREE),
      () => leases.claimSteer(TREE, "s-1", "call"),
      () => leases.clearSteer(TREE, "s-1"),
    ])
      await unreadableAs(read, "pending steer");
  });

  it("a fence document of another shape refuses the steer as StoreError.UnreadableRecord, nothing written", async () => {
    const { leases, fences, transitions } = await world();
    await fences.insertOne({ _id: treeIdOf("default", "root-1"), ...TREE, stopMode: 7 });

    await unreadableAs(() => leases.recordSteer(TREE, recordingOf("s-1")), "tree fence");
    expect(await leases.pendingSteerOf(TREE)).toBeUndefined();
    expect(await transitions.countDocuments()).toBe(0);
  });

  it("markErased and a tenant's eraseData both leave no directive behind", async () => {
    const { leases, fences } = await world();
    await leases.recordSteer(TREE, recordingOf("s-1"));
    const other = { ...TREE, rootExecutionId: "root-2" };
    await leases.recordSteer(other, recordingOf("s-2"));

    await leases.markErased(TREE);
    await leases.eraseData({
      scope: { kind: ErasureKind.Tenant, tenantId: "default" },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });

    expect(await leases.pendingSteerOf(TREE)).toBeUndefined();
    expect(await leases.pendingSteerOf(other)).toBeUndefined();
    const raw = await fences.find({}, { projection: { pendingSteer: 1 } }).toArray();
    expect(raw.map((row) => row.pendingSteer ?? null)).toEqual([null, null]);
  });
});
