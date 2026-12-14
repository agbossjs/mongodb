/**
 * agbossjs/agboss#1471 on a recording fake (no server): the trees a scope reaches — the fence documents that carry its keys
 * and, for a tenant, the roots of the claimed ids no fence names — in pages by root id, and the irreversible mark of a tree's
 * erasure.
 */
import { ErasureKind, type ErasureScope } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { Collections } from "../../src/index.js";
import { markedErased, scopedTrees } from "../../src/stores/erasure/erasure-trees.js";
import { treeIdOf } from "../../src/stores/keys.js";
import { recordingDb, SESSION } from "../support/recording-db.js";

const TENANT: ErasureScope = { kind: ErasureKind.Tenant, tenantId: "t" };
const OWNER: ErasureScope = { kind: ErasureKind.Owner, tenantId: "t", ownerId: "o" };
const THREAD: ErasureScope = { kind: ErasureKind.Thread, tenantId: "t", threadId: "th" };
const fence = (root: string, extra: Record<string, unknown> = {}) => ({
  tenantId: "t",
  rootExecutionId: root,
  ...extra,
});
const fences = `${Collections.TreeFences}.find`;

describe("the trees of a scope", () => {
  it("are the fence documents carrying the scope's keys after the page's start, in root order, one more than the page", async () => {
    for (const [scope, filter] of [
      [TENANT, { tenantId: "t" }],
      [OWNER, { tenantId: "t", ownerId: "o" }],
      [THREAD, { tenantId: "t", threadId: "th" }],
    ] as const) {
      const world = recordingDb();

      await scopedTrees(world.db as never, scope, { after: "r5", limit: 4 });

      expect(
        world
          .of(Collections.TreeFences)
          .slice(0, 3)
          .map((call) => [call.method, call.args]),
      ).toStrictEqual([
        ["find", [{ ...filter, rootExecutionId: { $gt: "r5" } }]],
        ["sort", [{ rootExecutionId: 1 }]],
        ["limit", [5]],
      ]);
    }
  });

  it("start at the beginning when no page start is given", async () => {
    const world = recordingDb();

    await scopedTrees(world.db as never, THREAD, { limit: 2 });

    expect(world.of(Collections.TreeFences, "find")[0]?.args[0]).toStrictEqual({
      tenantId: "t",
      threadId: "th",
      rootExecutionId: { $gt: "" },
    });
  });

  it("say what the fence says of each: its keys when it has them, a cancel asked, an erasure done", async () => {
    const world = recordingDb({
      [fences]: [
        [
          fence("r1", {
            ownerId: "o",
            threadId: "th",
            cancelRequestedAt: new Date(1),
            erasedAt: new Date(2),
          }),
          fence("r2", { ownerId: null, threadId: null, cancelRequestedAt: null, erasedAt: null }),
          fence("r3"),
        ],
      ],
    });

    const page = await scopedTrees(world.db as never, OWNER, { limit: 5 });

    expect(page).toStrictEqual({
      items: [
        {
          ...{ tenantId: "t", rootExecutionId: "r1", ownerId: "o", threadId: "th" },
          ...{ isCancelRequested: true, isErased: true },
        },
        { tenantId: "t", rootExecutionId: "r2", isCancelRequested: false, isErased: false },
        { tenantId: "t", rootExecutionId: "r3", isCancelRequested: false, isErased: false },
      ],
    });
  });

  it("end a page at its limit, naming the last root shown when more follow, and no more when none do", async () => {
    const more = recordingDb({ [fences]: [[fence("r1"), fence("r2"), fence("r3")]] });
    const page = await scopedTrees(more.db as never, THREAD, { limit: 2 });
    expect(page.items.map((item) => item.rootExecutionId)).toStrictEqual(["r1", "r2"]);
    expect(page.next).toBe("r2");

    const exact = recordingDb({ [fences]: [[fence("r1"), fence("r2")]] });
    const last = await scopedTrees(exact.db as never, THREAD, { limit: 2 });
    expect(last.items).toHaveLength(2);
    expect(Object.keys(last)).toStrictEqual(["items"]);

    const none = recordingDb();
    expect(await scopedTrees(none.db as never, THREAD, { limit: 2 })).toStrictEqual({ items: [] });
  });
});

describe("the order of the trees of a scope", () => {
  it("is the database's: byte for byte in UTF-8, where UTF-16 code units would put an astral id first", async () => {
    const astral = "\u{1F600}";
    const fullstop = "\uFF61";
    const world = recordingDb({
      [`${Collections.ExecutionIds}.distinct`]: [[astral, fullstop]],
      [fences]: [[], []],
    });

    const page = await scopedTrees(world.db as never, TENANT, { limit: 5 });

    expect(page.items.map((item) => item.rootExecutionId)).toStrictEqual([fullstop, astral]);
    const lookup = world.of(Collections.TreeFences, "find")[1]?.args[0] as {
      _id: { $in: string[] };
    };
    expect(lookup._id.$in).toStrictEqual([treeIdOf("t", fullstop), treeIdOf("t", astral)]);
  });

  it("puts the keyed and the unkeyed trees in one byte order", async () => {
    const world = recordingDb({
      [`${Collections.ExecutionIds}.distinct`]: [["b", "d"]],
      [fences]: [[fence("c"), fence("a")], []],
    });

    const page = await scopedTrees(world.db as never, TENANT, { limit: 9 });

    expect(page.items.map((item) => item.rootExecutionId)).toStrictEqual(["a", "b", "c", "d"]);
  });

  it("holds none and names no next on a page of limit 0, whatever there is", async () => {
    const world = recordingDb({ [fences]: [[fence("r1")]] });

    expect(await scopedTrees(world.db as never, THREAD, { limit: 0 })).toStrictEqual({ items: [] });
  });
});

describe("the trees of a tenant that no fence names", () => {
  const ids = `${Collections.ExecutionIds}.distinct`;

  it("are the roots of its claimed ids past the page's start, texts only, the first ones in order, each found by its fence id", async () => {
    const world = recordingDb({
      [ids]: [["r9", "r3", 5, null, "r1", "r5"]],
      [fences]: [[], [{ rootExecutionId: "r1" }]],
    });

    const page = await scopedTrees(world.db as never, TENANT, { after: "r0", limit: 2 });

    expect(world.of(Collections.ExecutionIds, "distinct")[0]?.args).toStrictEqual([
      "rootExecutionId",
      { tenantId: "t", rootExecutionId: { $gt: "r0" } },
    ]);
    const lookup = world.of(Collections.TreeFences, "find")[1];
    expect(lookup?.args).toStrictEqual([
      { _id: { $in: [treeIdOf("t", "r1"), treeIdOf("t", "r3"), treeIdOf("t", "r5")] } },
      { projection: { rootExecutionId: 1 } },
    ]);
    // r1 has a fence of its own (not unkeyed); r3 and r5 are, of which the page of 2 holds r3 and the next starts at r3
    expect(page.items.map((item) => item.rootExecutionId)).toStrictEqual(["r3", "r5"]);
    expect(page.items[0]).toStrictEqual({
      tenantId: "t",
      rootExecutionId: "r3",
      isCancelRequested: false,
      isErased: false,
    });
    expect(page.next).toBeUndefined();
  });

  it("are merged with the keyed trees in root order, and a page that is over names its last root", async () => {
    const world = recordingDb({
      [ids]: [["r1", "r3"]],
      [fences]: [[fence("r2"), fence("r4")], []],
    });

    const page = await scopedTrees(world.db as never, TENANT, { limit: 3 });

    expect(page.items.map((item) => item.rootExecutionId)).toStrictEqual(["r1", "r2", "r3"]);
    expect(page.next).toBe("r3");
  });

  it("are asked for one more than the page, and only for a tenant's scope", async () => {
    const world = recordingDb({ [ids]: [["r1", "r2", "r3", "r4"]] });
    await scopedTrees(world.db as never, TENANT, { limit: 2 });
    expect(
      (world.of(Collections.TreeFences, "find")[1]?.args[0] as { _id: { $in: string[] } })._id.$in,
    ).toHaveLength(3);

    const owner = recordingDb();
    await scopedTrees(owner.db as never, OWNER, { limit: 2 });
    expect(owner.of(Collections.ExecutionIds)).toStrictEqual([]);
  });
});

describe("the mark of a tree's erasure", () => {
  const tree = { tenantId: "t", rootExecutionId: "r", ownerId: "o", threadId: "th" };
  const now = new Date("2026-03-01T00:00:00.000Z");

  it("is one upsert in the session that sets the time once, keeps the keys it has, and clears the pause reason", async () => {
    const world = recordingDb();

    await markedErased(world.db as never, SESSION as never, tree, now);

    expect(world.of(Collections.TreeFences, "findOneAndUpdate")[0]?.args).toStrictEqual([
      { _id: treeIdOf("t", "r") },
      [
        {
          $set: {
            tenantId: { $ifNull: ["$tenantId", { $literal: "t" }] },
            rootExecutionId: { $ifNull: ["$rootExecutionId", { $literal: "r" }] },
            erasedAt: { $ifNull: ["$erasedAt", now] },
            ownerId: { $ifNull: ["$ownerId", "o"] },
            threadId: { $ifNull: ["$threadId", "th"] },
          },
        },
        {
          $unset: [
            "externalPauseReason",
            "pendingSteer",
            "holdReason",
            "holdBuild",
            "heldAt",
            "liftAt",
          ],
        },
      ],
      { upsert: true, returnDocument: "before", session: SESSION },
    ]);
  });

  it("gives a tree with no keys null ones", async () => {
    const world = recordingDb();

    await markedErased(
      world.db as never,
      SESSION as never,
      { tenantId: "t", rootExecutionId: "r" },
      now,
    );

    const stage = (
      world.of(Collections.TreeFences, "findOneAndUpdate")[0]?.args[1] as { $set: object }[]
    )[0]?.$set;
    expect(stage).toMatchObject({
      ownerId: { $ifNull: ["$ownerId", null] },
      threadId: { $ifNull: ["$threadId", null] },
    });
  });

  it("says whether this call set it: yes for a tree not erased before, no for one that was", async () => {
    for (const [before, expected] of [
      [null, true],
      [{}, true],
      [{ erasedAt: null }, true],
      [{ erasedAt: new Date(1) }, false],
    ] as const) {
      const world = recordingDb({ [`${Collections.TreeFences}.findOneAndUpdate`]: [before] });
      expect(await markedErased(world.db as never, SESSION as never, tree, now)).toBe(expected);
    }
  });
});
