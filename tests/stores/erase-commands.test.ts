/**
 * agbossjs/agboss#1471 on a recording fake (no server): the commands the erasure's small modules send — the guard of a
 * payload write, the block check of a start, the thread owner's claim, the children reached through their parent, and
 * the job document read back.
 */
import { ErasureKind, ErasureStatus, ExecutionError } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { Collections } from "../../src/index.js";
import { erasedWithChildren, CHILDREN } from "../../src/stores/erasure/erase-children.js";
import { isStartBlocked } from "../../src/stores/erasure/erasure-blocks.js";
import { assertNotErased, isErasedLeavingNone } from "../../src/stores/erasure/erasure-guard.js";
import { jobOf } from "../../src/stores/erasure/erasure-job-documents.js";
import { notedThreadOwner } from "../../src/stores/erasure/thread-owners.js";
import { idOf, treeIdOf } from "../../src/stores/keys.js";
import { COUNT_CHECK, seedStages } from "../../src/stores/tree-fence.js";
import { recordingDb, SESSION } from "../support/recording-db.js";

describe("the guard of a payload write", () => {
  it("writes the tree's fence in the session, reads its erasure after it, and lets a live tree pass", async () => {
    const world = recordingDb();

    await assertNotErased(
      world.db as never,
      SESSION as never,
      { tenantId: "t", rootExecutionId: "r" },
      "op",
    );

    const [write, read] = world.of(Collections.TreeFences);
    expect(write?.method).toBe("updateOne");
    expect(write?.args).toStrictEqual([
      { _id: treeIdOf("t", "r") },
      [...seedStages({ tenantId: "t", rootExecutionId: "r" }), COUNT_CHECK],
      { upsert: true, session: SESSION },
    ]);
    expect(read?.method).toBe("findOne");
    expect(read?.args).toStrictEqual([
      { _id: treeIdOf("t", "r") },
      { session: SESSION, projection: { erasedAt: 1 } },
    ]);
  });

  it("a write that names no root has nothing to guard", async () => {
    const world = recordingDb();

    await assertNotErased(
      world.db as never,
      SESSION as never,
      { tenantId: "t", rootExecutionId: undefined },
      "op",
    );

    expect(world.calls).toStrictEqual([]);
  });

  it("a tree with an erasure time refuses the write as an erased write of its root, naming the operation", async () => {
    const world = recordingDb({
      [`${Collections.TreeFences}.findOne`]: [{ erasedAt: new Date(5) }],
    });

    const refusal = assertNotErased(
      world.db as never,
      SESSION as never,
      { tenantId: "t", rootExecutionId: "r" },
      "op",
    );

    await expect(refusal).rejects.toBeInstanceOf(ExecutionError.Erased);
    await expect(refusal).rejects.toMatchObject({
      ...{ scopeKey: "op", effect: "op", tenantId: "t" },
      ...{ leaseExecutionId: "r", rootExecutionId: "r", token: 0 },
    });
  });

  it("a fence with no erasure time, or with none yet, lets the write pass", async () => {
    for (const fence of [{ erasedAt: null }, {}, null]) {
      const world = recordingDb({ [`${Collections.TreeFences}.findOne`]: [fence] });
      await expect(
        assertNotErased(
          world.db as never,
          SESSION as never,
          { tenantId: "t", rootExecutionId: "r" },
          "op",
        ),
      ).resolves.toBeUndefined();
    }
  });
});

describe("the guard of a write that is no claim", () => {
  const TREE = { tenantId: "t", rootExecutionId: "r" };

  it("deletes the fence it had to make, in the session, and reads the erasure after it", async () => {
    const world = recordingDb({
      [`${Collections.TreeFences}.updateOne`]: [{ upsertedCount: 1 }],
    });

    expect(await isErasedLeavingNone(world.db as never, SESSION as never, TREE)).toBe(false);

    expect(
      world.of(Collections.TreeFences).map(({ method, args }) => [method, args]),
    ).toStrictEqual([
      [
        "updateOne",
        [
          { _id: treeIdOf("t", "r") },
          [...seedStages(TREE), COUNT_CHECK],
          { upsert: true, session: SESSION },
        ],
      ],
      ["deleteOne", [{ _id: treeIdOf("t", "r") }, { session: SESSION }]],
      ["findOne", [{ _id: treeIdOf("t", "r") }, { session: SESSION, projection: { erasedAt: 1 } }]],
    ]);
  });

  it.each([
    [{ erasedAt: new Date(5) }, true],
    [{ erasedAt: null }, false],
  ])("keeps a fence that was there and says what it says: %o", async (fence, expected) => {
    const world = recordingDb({
      [`${Collections.TreeFences}.updateOne`]: [{ upsertedCount: 0 }],
      [`${Collections.TreeFences}.findOne`]: [fence],
    });

    expect(await isErasedLeavingNone(world.db as never, SESSION as never, TREE)).toBe(expected);
    expect(world.of(Collections.TreeFences, "deleteOne")).toStrictEqual([]);
  });
});

describe("the block check of a start", () => {
  const blockedBy = async (
    start: Parameters<typeof isStartBlocked>[2],
    found: unknown,
  ): Promise<{ blocked: boolean; filter: unknown; options: unknown }> => {
    const world = recordingDb({ [`${Collections.ErasureBlocks}.findOne`]: [found] });
    const blocked = await isStartBlocked(world.db as never, SESSION as never, start);
    const call = world.of(Collections.ErasureBlocks, "findOne")[0];
    return { blocked, filter: call?.args[0], options: call?.args[1] };
  };

  it("a tenant's block alone for a start that names no owner and no thread", async () => {
    const result = await blockedBy({ tenantId: "t" }, null);

    expect(result.blocked).toBe(false);
    expect(result.filter).toStrictEqual({ tenantId: "t", $or: [{ kind: ErasureKind.Tenant }] });
    expect(result.options).toStrictEqual({ session: SESSION, projection: { _id: 1 } });
  });

  it("adds the owner's block for a start that names an owner, and the thread's for one that names a thread", async () => {
    const both = await blockedBy({ tenantId: "t", ownerId: "o", threadId: "th" }, { _id: "b" });

    expect(both.blocked).toBe(true);
    expect(both.filter).toStrictEqual({
      tenantId: "t",
      $or: [
        { kind: ErasureKind.Tenant },
        { kind: ErasureKind.Owner, ownerId: "o" },
        { kind: ErasureKind.Thread, threadId: "th" },
      ],
    });
    expect((await blockedBy({ tenantId: "t", ownerId: "o" }, null)).filter).toStrictEqual({
      tenantId: "t",
      $or: [{ kind: ErasureKind.Tenant }, { kind: ErasureKind.Owner, ownerId: "o" }],
    });
    expect((await blockedBy({ tenantId: "t", threadId: "th" }, null)).filter).toStrictEqual({
      tenantId: "t",
      $or: [{ kind: ErasureKind.Tenant }, { kind: ErasureKind.Thread, threadId: "th" }],
    });
  });
});

describe("the owner of a thread", () => {
  const at = { tenantId: "t", threadId: "th", ownerId: "o" };

  it("is inserted once with no owner, then set once where it has none, in the session", async () => {
    const world = recordingDb();

    await notedThreadOwner(world.db as never, SESSION as never, at);

    expect(
      world.of(Collections.ThreadOwners).map((call) => [call.method, call.args]),
    ).toStrictEqual([
      [
        "updateOne",
        [
          { _id: idOf("t", "th") },
          { $setOnInsert: { tenantId: "t", threadId: "th", owner: null } },
          { upsert: true, session: SESSION },
        ],
      ],
      [
        "updateOne",
        [{ _id: idOf("t", "th"), owner: null }, { $set: { owner: "o" } }, { session: SESSION }],
      ],
    ]);
  });

  it("is only inserted for a claim that names no owner", async () => {
    const world = recordingDb();

    await notedThreadOwner(world.db as never, undefined, { ...at, ownerId: undefined });

    expect(world.of(Collections.ThreadOwners)).toHaveLength(1);
  });

  it("is the same owner's when it was set already; another's is refused, naming the thread", async () => {
    const mine = recordingDb({
      [`${Collections.ThreadOwners}.updateOne`]: [{ matchedCount: 1 }, { matchedCount: 0 }],
      [`${Collections.ThreadOwners}.findOne`]: [{ owner: "o" }],
    });
    await expect(notedThreadOwner(mine.db as never, SESSION as never, at)).resolves.toBeUndefined();
    expect(mine.of(Collections.ThreadOwners, "findOne")[0]?.args).toStrictEqual([
      { _id: idOf("t", "th") },
      { session: SESSION, projection: { owner: 1 } },
    ]);

    for (const held of [{ owner: "someone" }, { owner: null }, null]) {
      const other = recordingDb({
        [`${Collections.ThreadOwners}.updateOne`]: [{ matchedCount: 1 }, { matchedCount: 0 }],
        [`${Collections.ThreadOwners}.findOne`]: [held],
      });
      const refusal = notedThreadOwner(other.db as never, SESSION as never, at);
      await expect(refusal).rejects.toBeInstanceOf(ExecutionError.ThreadOwnerMismatch);
      await expect(refusal).rejects.toMatchObject({
        message: 'Thread "th" belongs to another owner',
        details: { thread: "th" },
      });
    }
  });

  it("is settled by the first matching write: no read, no refusal", async () => {
    const world = recordingDb({
      [`${Collections.ThreadOwners}.updateOne`]: [{ matchedCount: 1 }, { matchedCount: 1 }],
    });

    await notedThreadOwner(world.db as never, SESSION as never, at);

    expect(world.of(Collections.ThreadOwners, "findOne")).toStrictEqual([]);
  });
});

describe("the children erased with their parents", () => {
  const link = CHILDREN.agboss_pause_notices;

  it("are deleted by the parents' pairs, then the parents by id, in one transaction per batch, and counted", async () => {
    const parents = [
      { _id: "p1", tenantId: "t", pauseId: "a" },
      { _id: "p2", tenantId: "t", pauseId: "b" },
    ];
    const world = recordingDb({
      "agboss_pauses.find": [parents, []],
      agboss_pause_notices_x: [],
    });
    const erased: Record<string, number> = { agboss_pauses: 1 };

    if (link === undefined) throw new Error("no link");
    await erasedWithChildren(
      world.connection as never,
      "agboss_pauses",
      { rootExecutionId: "r" },
      new Map([["agboss_pause_notices", link]]),
      erased,
    );

    expect(world.of("agboss_pauses", "find")[0]?.args).toStrictEqual([
      { rootExecutionId: "r" },
      { projection: { tenantId: 1, pauseId: 1 } },
    ]);
    expect(world.of("agboss_pauses", "limit")[0]?.args).toStrictEqual([200]);
    expect(world.of("agboss_pause_notices", "deleteMany")[0]?.args).toStrictEqual([
      {
        $or: [
          { tenantId: "t", pauseId: "a" },
          { tenantId: "t", pauseId: "b" },
        ],
      },
      { session: SESSION },
    ]);
    expect(world.of("agboss_pauses", "deleteMany")[0]?.args).toStrictEqual([
      { _id: { $in: ["p1", "p2"] } },
      { session: SESSION },
    ]);
    expect(world.of("agboss_pauses", "find")).toHaveLength(2);
  });

  it("add what each collection lost to what was counted, and stop at the first empty batch", async () => {
    const world = recordingDb({
      "agboss_pauses.find": [[{ _id: "p1", tenantId: "t", pauseId: "a" }], []],
      "agboss_pause_notices.deleteMany": [{ deletedCount: 3 }],
      "agboss_pauses.deleteMany": [{ deletedCount: 1 }],
    });
    const erased: Record<string, number> = { agboss_pauses: 5 };
    if (link === undefined) throw new Error("no link");

    await erasedWithChildren(
      world.connection as never,
      "agboss_pauses",
      {},
      new Map([["agboss_pause_notices", link]]),
      erased,
    );

    expect(erased).toStrictEqual({ agboss_pauses: 6, agboss_pause_notices: 3 });
  });

  it("read the parent columns of every link, and none when there is no link", async () => {
    const world = recordingDb({ "agboss_pauses.find": [[]] });

    await erasedWithChildren(world.connection as never, "agboss_pauses", {}, new Map(), {});

    expect(world.of("agboss_pauses", "find")[0]?.args[1]).toStrictEqual({ projection: {} });
  });
});

describe("a job document read back", () => {
  const row = (extra: Record<string, unknown>) => ({
    ...{ _id: "job-1", tenantId: "t", kind: ErasureKind.Tenant, ownerId: null, threadId: null },
    ...{ actorHash: null, sealedActorId: null, status: ErasureStatus.Erasing, options: "{}" },
    ...{ state: "{}", createdAt: 5, epoch: 2 },
    ...extra,
  });

  it("selects by the key its kind names", () => {
    expect(jobOf(row({})).selector).toStrictEqual({ kind: ErasureKind.Tenant, tenantId: "t" });
    expect(jobOf(row({ kind: ErasureKind.Owner, ownerId: "o" })).selector).toStrictEqual({
      kind: ErasureKind.Owner,
      tenantId: "t",
      ownerId: "o",
    });
    expect(jobOf(row({ kind: ErasureKind.Thread, threadId: "th" })).selector).toStrictEqual({
      kind: ErasureKind.Thread,
      tenantId: "t",
      threadId: "th",
    });
  });

  it("refuses a document that lacks the key its kind names, never selecting an empty key", () => {
    for (const kind of [ErasureKind.Owner, ErasureKind.Thread, ErasureKind.Actor])
      expect(() => jobOf(row({ kind }))).toThrow(
        "an erasure job document lacks the key its kind names",
      );
  });

  it("keeps the sealed actor of a job that has one, and none otherwise", () => {
    expect(jobOf(row({ sealedActorId: "seal" })).sealedActorId).toBe("seal");
    expect("sealedActorId" in jobOf(row({}))).toBe(false);
  });
});
