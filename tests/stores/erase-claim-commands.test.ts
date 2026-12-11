/**
 * agbossjs/agboss#1471 on a recording fake (no server): what the claim of an execution id reads and writes in its transaction —
 * the root's fence, the erased and blocked checks (the claim's own keys and the fence's), the id inserted once under its root,
 * the thread's owner, the keys the fence carries.
 */
import { ErasureInProgressError, ErasureKind, ExecutionError } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { Collections } from "../../src/index.js";
import { claimedWithKeys } from "../../src/stores/erasure/erasure-claim.js";
import { idOf, treeIdOf } from "../../src/stores/keys.js";
import { recordingDb, SESSION, type RecordingDb } from "../support/recording-db.js";

const identity = {
  ...{ tenantId: "t", executionId: "e-1", rootExecutionId: "r-1" },
  ...{ ownerId: "o", threadId: "th" },
};
const claim = (world: RecordingDb, extra: Record<string, unknown> = {}): Promise<boolean> =>
  claimedWithKeys(world.db as never, SESSION as never, { ...identity, ...extra });
const blockFilters = (world: RecordingDb): unknown[] =>
  world.of(Collections.ErasureBlocks, "findOne").map((call) => call.args[0]);

describe("the claim of an execution id", () => {
  it("reads the root's fence and the id in the session, inserts the id under its root, and notes the thread's owner", async () => {
    const world = recordingDb();

    expect(await claim(world)).toBe(true);

    expect(world.of(Collections.TreeFences, "findOne")[0]?.args).toStrictEqual([
      { _id: treeIdOf("t", "r-1") },
      { session: SESSION },
    ]);
    expect(world.of(Collections.ExecutionIds, "findOne")[0]?.args).toStrictEqual([
      { _id: "e-1" },
      { session: SESSION, projection: { _id: 1 } },
    ]);
    expect(world.of(Collections.ExecutionIds, "insertOne")[0]?.args).toStrictEqual([
      { _id: "e-1", tenantId: "t", rootExecutionId: "r-1" },
      { session: SESSION },
    ]);
    expect(world.of(Collections.ThreadOwners, "updateOne")[0]?.args).toStrictEqual([
      { _id: idOf("t", "th") },
      { $setOnInsert: { tenantId: "t", threadId: "th", owner: null } },
      { upsert: true, session: SESSION },
    ]);
  });

  it("is its own root when it names none", async () => {
    const world = recordingDb();

    await claim(world, { rootExecutionId: undefined });

    expect(world.of(Collections.TreeFences, "findOne")[0]?.args[0]).toStrictEqual({
      _id: treeIdOf("t", "e-1"),
    });
    expect(world.of(Collections.ExecutionIds, "insertOne")[0]?.args[0]).toStrictEqual({
      _id: "e-1",
      tenantId: "t",
      rootExecutionId: "e-1",
    });
  });

  it("is false for an id kept already, and writes nothing: no owner, no id, no fence key", async () => {
    const world = recordingDb({ [`${Collections.ExecutionIds}.findOne`]: [{ _id: "e-1" }] });

    expect(await claim(world)).toBe(false);

    for (const written of ["insertOne", "updateOne"])
      expect(world.calls.filter((call) => call.method === written)).toStrictEqual([]);
  });

  it("notes no thread owner for a claim that names no thread", async () => {
    const world = recordingDb();

    await claim(world, { threadId: undefined });

    expect(world.of(Collections.ThreadOwners)).toStrictEqual([]);
  });

  it("leaves the fence's keys alone for a claim that names neither owner nor thread", async () => {
    const world = recordingDb();

    await claim(world, { ownerId: undefined, threadId: undefined });

    expect(world.of(Collections.TreeFences, "updateOne")).toStrictEqual([]);
  });

  it("gives the fence the owner and the thread only where it has none, one write that makes the document", async () => {
    const world = recordingDb();

    await claim(world);

    expect(world.of(Collections.TreeFences, "updateOne")[0]?.args).toStrictEqual([
      { _id: treeIdOf("t", "r-1") },
      [
        {
          $set: {
            tenantId: { $ifNull: ["$tenantId", { $literal: "t" }] },
            rootExecutionId: { $ifNull: ["$rootExecutionId", { $literal: "r-1" }] },
            ownerId: { $ifNull: ["$ownerId", "o"] },
            threadId: { $ifNull: ["$threadId", "th"] },
          },
        },
      ],
      { upsert: true, session: SESSION },
    ]);
    const owner = recordingDb();
    await claim(owner, { threadId: undefined });
    expect(
      (owner.of(Collections.TreeFences, "updateOne")[0]?.args[1] as { $set: object }[])[0]?.$set,
    ).toMatchObject({
      ownerId: { $ifNull: ["$ownerId", "o"] },
      threadId: { $ifNull: ["$threadId", null] },
    });
    const thread = recordingDb();
    await claim(thread, { ownerId: undefined });
    expect(
      (thread.of(Collections.TreeFences, "updateOne")[0]?.args[1] as { $set: object }[])[0]?.$set,
    ).toMatchObject({
      ownerId: { $ifNull: ["$ownerId", null] },
      threadId: { $ifNull: ["$threadId", "th"] },
    });
  });
});

describe("what refuses a claim", () => {
  it("a root erased: refused as an erased claim of the id, naming the claim", async () => {
    const world = recordingDb({
      [`${Collections.TreeFences}.findOne`]: [{ erasedAt: new Date(5) }],
    });

    const refusal = claim(world);

    await expect(refusal).rejects.toBeInstanceOf(ExecutionError.Erased);
    await expect(refusal).rejects.toMatchObject({
      ...{ scopeKey: "claim", effect: "claimExecutionId", tenantId: "t" },
      ...{ leaseExecutionId: "e-1", rootExecutionId: "r-1", token: 0 },
    });
    expect(world.of(Collections.ExecutionIds)).toStrictEqual([]);
  });

  it("an erased claim that names no root has its own id for the root", async () => {
    const world = recordingDb({
      [`${Collections.TreeFences}.findOne`]: [{ erasedAt: new Date(5) }],
    });

    await expect(claim(world, { rootExecutionId: undefined })).rejects.toMatchObject({
      rootExecutionId: "e-1",
    });
  });

  it("a block on the claim's own keys, checked with its tenant, owner and thread", async () => {
    const world = recordingDb({ [`${Collections.ErasureBlocks}.findOne`]: [{ _id: "b" }] });

    await expect(claim(world)).rejects.toBeInstanceOf(ErasureInProgressError);

    expect(blockFilters(world)).toStrictEqual([
      {
        tenantId: "t",
        $or: [
          { kind: ErasureKind.Tenant },
          { kind: ErasureKind.Owner, ownerId: "o" },
          { kind: ErasureKind.Thread, threadId: "th" },
        ],
      },
    ]);
  });

  it("a block on the keys the root's fence carries, which the claim does not name", async () => {
    const world = recordingDb({
      [`${Collections.TreeFences}.findOne`]: [{ ownerId: "fo", threadId: "fth" }],
      [`${Collections.ErasureBlocks}.findOne`]: [null, { _id: "b" }],
    });

    await expect(claim(world, { ownerId: undefined, threadId: undefined })).rejects.toBeInstanceOf(
      ErasureInProgressError,
    );

    expect(blockFilters(world)[1]).toStrictEqual({
      tenantId: "t",
      $or: [
        { kind: ErasureKind.Tenant },
        { kind: ErasureKind.Owner, ownerId: "fo" },
        { kind: ErasureKind.Thread, threadId: "fth" },
      ],
    });
  });

  it("a fence that carries no keys adds none to the second check, and nothing blocked claims", async () => {
    const world = recordingDb({
      [`${Collections.TreeFences}.findOne`]: [{ ownerId: null, threadId: null }],
    });

    expect(await claim(world)).toBe(true);

    expect(blockFilters(world)[1]).toStrictEqual({
      tenantId: "t",
      $or: [{ kind: ErasureKind.Tenant }],
    });
  });
});
