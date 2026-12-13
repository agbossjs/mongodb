/**
 * The erasure's side of a pending directive (agbossjs/agboss#1529, #1471) on a real MongoDB with two instances: the
 * core's `execution-lease-steer-erasure.cases.ts`, restated here because `storeConformance` does not run them for a
 * store outside the core (they are not exported). A steer is refused while an erasure blocks the keys it names or the
 * keys the fence document keeps, for good once the tree is erased, and `markErased` clears the directive; a steer that
 * makes the document keeps the owner and thread it names, so an erasure by either finds the tree.
 */
import {
  ErasureInProgressError,
  ErasureKind,
  ExecutionError,
  StoreClock,
  StoreTimeSource,
  type ExecutionLeaseRepository,
  type SteerRecording,
} from "@agboss/core";
import { beforeEach, describe, expect, it } from "vitest";
import { MongoExecutionLeaseRepository } from "../../src/index.js";
import { HandClock } from "../contracts/lease-races.js";
import { instanceConnection } from "../contracts/mongodb-store.js";
import { TestApplicationContext } from "../support/application-context.js";
import { emptyAll, testDatabase } from "../support/database.js";

const database = testDatabase();
beforeEach(() => emptyAll(database.url()));

const TREE = { tenantId: "default", rootExecutionId: "root-1" };

const recordingOf = (steerId: string): SteerRecording => ({
  steer: {
    steerId,
    maskedInstruction: `answer in bullet points (${steerId})`,
    createdAt: "2026-12-13T10:00:00.000Z",
  },
  ownerId: "owner-1",
  transition: { tenantId: "default", threadId: "thread-1", actor: "ops-lead", reason: steerId },
});

async function instances(): Promise<{
  first: ExecutionLeaseRepository;
  second: ExecutionLeaseRepository;
}> {
  const make = async (name: string) =>
    new MongoExecutionLeaseRepository(
      await instanceConnection(database, name),
      new StoreClock(StoreTimeSource.Test, new HandClock()),
      new TestApplicationContext(name),
    );
  return { first: await make("instance-1"), second: await make("instance-2") };
}

async function refusedWithNothingWritten(
  store: ExecutionLeaseRepository,
  error: abstract new (...args: never[]) => Error,
): Promise<void> {
  const before = await store.pendingSteerOf(TREE);
  await expect(store.recordSteer(TREE, recordingOf("refused"))).rejects.toBeInstanceOf(error);
  expect(await store.pendingSteerOf(TREE)).toEqual(before);
}

describe("a pending directive and the erasure", () => {
  it("an erasure blocking the owner refuses the steer and an erased tree refuses it for good — and markErased clears it", async () => {
    const { first, second } = await instances();
    await first.recordSteer(TREE, recordingOf("s-1"));
    await second.openErasure({
      jobId: "job-1",
      selector: { kind: ErasureKind.Owner, tenantId: "default", ownerId: "owner-1" },
      options: "{}",
    });
    await refusedWithNothingWritten(first, ErasureInProgressError);
    await second.cancelErasure("job-1");

    await second.markErased(TREE);

    expect(await first.pendingSteerOf(TREE)).toBeUndefined();
    await refusedWithNothingWritten(first, ExecutionError.Erased);
  });

  it("a steer on a tree with no fence document keeps the owner and thread it names; a document's own keys are never replaced", async () => {
    const { first, second } = await instances();
    await first.recordSteer(TREE, recordingOf("s-1"));
    const byOwner = await second.treesOfScope(
      { kind: ErasureKind.Owner, tenantId: "default", ownerId: "owner-1" },
      { limit: 10 },
    );
    const byThread = await second.treesOfScope(
      { kind: ErasureKind.Thread, tenantId: "default", threadId: "thread-1" },
      { limit: 10 },
    );
    expect(byOwner.items.map((tree) => tree.rootExecutionId)).toEqual(["root-1"]);
    expect(byThread.items.map((tree) => tree.rootExecutionId)).toEqual(["root-1"]);
    await second.markErased({ ...TREE, ownerId: "owner-1", threadId: "thread-1" });
    expect(await first.pendingSteerOf(TREE)).toBeUndefined();

    const claimed = { ...TREE, rootExecutionId: "root-2" };
    await first.claimExecutionId({
      executionId: "root-2",
      tenantId: "default",
      ownerId: "owner-0",
      threadId: "thread-0",
    });
    await first.recordSteer(claimed, recordingOf("s-2"));
    const kept = await second.treesOfScope(
      { kind: ErasureKind.Owner, tenantId: "default", ownerId: "owner-0" },
      { limit: 10 },
    );
    expect(kept.items).toEqual([
      expect.objectContaining({ ...claimed, ownerId: "owner-0", threadId: "thread-0" }),
    ]);
  });

  it("an erasure of the owner or thread the document keeps blocks a steer naming others, and one of the owner the steer names blocks it on a document of another", async () => {
    const { first, second } = await instances();
    await first.claimExecutionId({
      executionId: "root-1",
      tenantId: "default",
      ownerId: "owner-kept",
      threadId: "thread-kept",
    });
    for (const [jobId, selector] of [
      ["job-kept", { kind: ErasureKind.Owner, tenantId: "default", ownerId: "owner-kept" }],
      ["job-given", { kind: ErasureKind.Owner, tenantId: "default", ownerId: "owner-1" }],
      ["job-thread", { kind: ErasureKind.Thread, tenantId: "default", threadId: "thread-kept" }],
    ] as const) {
      await second.openErasure({ jobId, selector, options: "{}" });
      await expect(first.recordSteer(TREE, recordingOf(jobId))).rejects.toBeInstanceOf(
        ErasureInProgressError,
      );
      await second.cancelErasure(jobId);
    }

    expect(await first.pendingSteerOf(TREE)).toBeUndefined();
    expect((await first.recordSteer(TREE, recordingOf("s-4"))).superseded).toBeUndefined();
  });
});
