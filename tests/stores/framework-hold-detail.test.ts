/**
 * agbossjs/agboss#1458, #1341 on a recording fake (no server): the framework's hold of a tree as the client sends it — one
 * pipeline of the tree's fence document, the history document only when this call changed the hold, the lift's start latched,
 * the held trees in pages — and what a mark reads of the root's lease and writes of a thread's status.
 */
import { HoldReason, StatusTrigger, ThreadStatus, type NewStatusTransition } from "@agboss/core";
import { heldCursorOf } from "@agboss/core/stores";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Collections } from "../../src/index.js";
import {
  clearedHold,
  heldTreesOf,
  latchedLift,
  raisedHold,
} from "../../src/stores/framework-hold.js";
import { holdOf } from "../../src/stores/hold-fields.js";
import { treeIdOf } from "../../src/stores/keys.js";
import { lockedRootToken, sessionOf } from "../../src/stores/lease-marks.js";
import { COUNT_CHECK, seedStages } from "../../src/stores/tree-fence.js";
import { recordingDb, SESSION } from "../support/recording-db.js";

const statusWritten = vi.hoisted(() => vi.fn());

vi.mock("../../src/stores/status-log.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/stores/status-log.js")>()),
  appendStatus: statusWritten,
}));

beforeEach(() => {
  statusWritten.mockClear();
});

const TREE = { tenantId: "t", rootExecutionId: "r" };
const ID = treeIdOf("t", "r");
const CLOCK = { now: () => new Date(1234) } as never;
const TRANSITION: NewStatusTransition = {
  tenantId: "t",
  threadId: "th",
  toStatus: ThreadStatus.Paused,
  trigger: StatusTrigger.Pause,
};
const fences = `${Collections.TreeFences}.findOneAndUpdate`;
const leases = `${Collections.ExecutionLeases}.findOneAndUpdate`;
const HELD = {
  holdReason: HoldReason.CheckpointUnreadable,
  holdBuild: "b1",
  heldAt: 100,
  liftAt: null,
  holdEpoch: 2,
};
const scopeOf = (world: ReturnType<typeof recordingDb>, withSession = true) => ({
  db: world.db as never,
  ...(withSession ? { session: SESSION as never } : {}),
});

describe("the session of a mark", () => {
  it("is the scope's when it has one, and none outside a transaction", () => {
    expect(sessionOf({ db: {} as never, session: SESSION as never })).toStrictEqual({
      session: SESSION,
    });
    expect(sessionOf({ db: {} as never })).toStrictEqual({});
  });
});

describe("the root's lease token a pause fences", () => {
  it("is read after the lease document is written in the session: its token, its 0.1.0 epoch, or 0 for none", async () => {
    for (const [lease, token] of [
      [{ token: 5 }, 5],
      [{ leaseEpoch: 4 }, 4],
      [null, 0],
    ] as const) {
      const world = recordingDb({ [leases]: [lease] });

      expect(await lockedRootToken(scopeOf(world), TREE)).toBe(token);
      expect(world.of(Collections.ExecutionLeases, "findOneAndUpdate")[0]?.args).toStrictEqual([
        { _id: ID },
        { $inc: { fenceChecks: 1 } },
        { session: SESSION, returnDocument: "after" },
      ]);
    }
  });

  it("is refused outside a transaction, naming why", async () => {
    const world = recordingDb();

    await expect(lockedRootToken(scopeOf(world, false), TREE)).rejects.toThrow(
      "an Immediate pause is written in a transaction",
    );
    expect(world.calls).toStrictEqual([]);
  });
});

describe("the hold a fence document carries", () => {
  it("names the build only when there is one, and counts a hold without an epoch as the first", () => {
    expect(holdOf({ holdReason: HoldReason.CheckpointUnreadable, holdBuild: "b1" })).toStrictEqual({
      reason: HoldReason.CheckpointUnreadable,
      heldByBuildId: "b1",
      heldAt: 0,
      liftAt: null,
      holdEpoch: 1,
    });
    for (const holdBuild of [null, undefined])
      expect(
        "heldByBuildId" in
          (holdOf({ holdReason: HoldReason.CheckpointUnreadable, holdBuild }) ?? {}),
      ).toBe(false);
    expect(holdOf({ holdReason: null })).toBeUndefined();
    expect(holdOf({})).toBeUndefined();
  });
});

describe("raising a hold", () => {
  const request = { reason: HoldReason.CheckpointUnreadable, heldByBuildId: "b1" };

  it("is one pipeline of the fence document in the session: free trees get the hold, held ones keep theirs, the fence rises to the lease's token", async () => {
    const world = recordingDb({
      [leases]: [{ token: 7 }],
      [fences]: [null],
      [`${Collections.TreeFences}.findOne`]: [null, HELD],
    });

    const hold = await raisedHold(scopeOf(world), TREE, { request, clock: CLOCK });

    const free = { $eq: [{ $ifNull: ["$holdReason", null] }, null] };
    const whileFree = (raised: unknown, field: string) => ({
      $cond: [free, raised, { $ifNull: [`$${field}`, null] }],
    });
    expect(world.of(Collections.TreeFences, "findOneAndUpdate")[0]?.args).toStrictEqual([
      { _id: ID, erasedAt: null },
      [
        ...seedStages(TREE),
        {
          $set: {
            holdBuild: whileFree({ $literal: "b1" }, "holdBuild"),
            heldAt: whileFree(1234, "heldAt"),
            liftAt: whileFree(null, "liftAt"),
            holdEpoch: {
              $cond: [
                free,
                { $add: [{ $ifNull: ["$holdEpoch", 0] }, 1] },
                { $ifNull: ["$holdEpoch", 1] },
              ],
            },
            holdReason: { $ifNull: ["$holdReason", { $literal: HoldReason.CheckpointUnreadable }] },
            fencedThroughToken: { $max: [{ $ifNull: ["$fencedThroughToken", 0] }, 7] },
          },
        },
      ],
      { upsert: true, returnDocument: "before", session: SESSION },
    ]);
    // an erased tree is refused first (#1604), in the raise's session, before the lease is touched
    expect(world.calls[0]).toStrictEqual({
      collection: Collections.TreeFences,
      method: "findOne",
      args: [{ _id: ID, erasedAt: { $ne: null } }, { session: SESSION }],
    });
    expect(world.of(Collections.TreeFences, "findOne")[1]?.args).toStrictEqual([
      { _id: ID },
      { session: SESSION },
    ]);
    expect(hold).toStrictEqual({
      reason: HoldReason.CheckpointUnreadable,
      heldByBuildId: "b1",
      heldAt: 100,
      liftAt: null,
      holdEpoch: 2,
    });
  });

  it("names no build as a null one in the pipeline", async () => {
    const world = recordingDb({
      [leases]: [{ token: 1 }],
      [`${Collections.TreeFences}.findOne`]: [null, HELD],
    });

    await raisedHold(scopeOf(world), TREE, { request: { reason: request.reason }, clock: CLOCK });

    const stage = (
      world.of(Collections.TreeFences, "findOneAndUpdate")[0]?.args[1] as {
        $set: { holdBuild: { $cond: unknown[] } };
      }[]
    )[1];
    expect(stage?.$set.holdBuild.$cond[1]).toStrictEqual({ $literal: null });
  });

  it("writes the history document when this call raised the hold, and not when the tree was held already", async () => {
    const fresh = recordingDb({
      [leases]: [{ token: 1 }],
      [fences]: [null],
      [`${Collections.TreeFences}.findOne`]: [null, HELD],
    });
    await raisedHold(scopeOf(fresh), TREE, { request, clock: CLOCK, transition: TRANSITION });
    expect(statusWritten).toHaveBeenCalledTimes(1);
    expect(statusWritten).toHaveBeenCalledWith(fresh.db, SESSION, TRANSITION, new Date(1234));

    statusWritten.mockClear();
    const held = recordingDb({
      [leases]: [{ token: 1 }],
      [fences]: [HELD],
      [`${Collections.TreeFences}.findOne`]: [null, HELD],
    });
    await raisedHold(scopeOf(held), TREE, { request, clock: CLOCK, transition: TRANSITION });
    expect(statusWritten).not.toHaveBeenCalled();
  });

  it("fails when the hold just raised is not on the document", async () => {
    const world = recordingDb({
      [leases]: [{ token: 1 }],
      [`${Collections.TreeFences}.findOne`]: [null, {}],
    });

    await expect(raisedHold(scopeOf(world), TREE, { request, clock: CLOCK })).rejects.toThrow(
      "the hold just raised is not on its fence document",
    );
  });

  it("is refused outside a transaction", async () => {
    await expect(
      raisedHold(scopeOf(recordingDb(), false), TREE, { request, clock: CLOCK }),
    ).rejects.toThrow("an Immediate pause is written in a transaction");
  });
});

describe("latching the lift and clearing the hold", () => {
  it("latches the lift's start once on a held tree and answers the hold, or none for a tree that is not held", async () => {
    const world = recordingDb({ [fences]: [{ ...HELD, liftAt: 55 }, null] });

    expect((await latchedLift(scopeOf(world), TREE, 55))?.liftAt).toBe(55);
    expect(await latchedLift(scopeOf(world), TREE, 55)).toBeUndefined();
    expect(world.of(Collections.TreeFences, "findOneAndUpdate")[0]?.args).toStrictEqual([
      { _id: ID, holdReason: { $type: "string" }, erasedAt: null },
      [{ $set: { liftAt: { $ifNull: ["$liftAt", 55] } } }],
      { returnDocument: "after" },
    ]);
  });

  it("clears the hold of a held tree in the session and writes the history document once, when it was cleared", async () => {
    const world = recordingDb({
      [`${Collections.TreeFences}.updateOne`]: [{ modifiedCount: 1 }, { modifiedCount: 0 }],
    });
    const clear = { clock: CLOCK, transition: TRANSITION };

    await clearedHold(scopeOf(world), TREE, clear);
    await clearedHold(scopeOf(world), TREE, clear);

    expect(world.of(Collections.TreeFences, "updateOne")[0]?.args).toStrictEqual([
      { _id: ID, holdReason: { $type: "string" }, erasedAt: null },
      { $set: { holdReason: null, holdBuild: null, heldAt: null, liftAt: null } },
      { session: SESSION },
    ]);
    expect(statusWritten).toHaveBeenCalledTimes(1);
  });
});

describe("the held trees", () => {
  const row = (root: string, extra: Record<string, unknown> = {}) => ({
    ...{ tenantId: "t", rootExecutionId: root },
    ...HELD,
    ...extra,
  });
  const held = (found: object[], query: Parameters<typeof heldTreesOf>[1]) => {
    const world = recordingDb({ [`${Collections.TreeFences}.find`]: [found] });
    return { world, done: heldTreesOf({ db: world.db as never }, query) };
  };

  it("are asked for with the tenant, the reason and the build the query names, after the cursor, in key order, one more than the page", async () => {
    const { world, done } = held([], {
      ...{ tenantId: "t", reason: HoldReason.CheckpointUnreadable, heldByBuildId: "b1" },
      ...{ limit: 2, after: heldCursorOf({ tenantId: "t", rootExecutionId: "r0" }) },
    });

    await done;

    expect(world.of(Collections.TreeFences).map((call) => [call.method, call.args])).toStrictEqual([
      [
        "find",
        [
          {
            $and: [
              { holdReason: { $type: "string" } },
              { tenantId: "t" },
              { holdReason: HoldReason.CheckpointUnreadable },
              { holdBuild: "b1" },
              {
                $or: [
                  { tenantId: { $gt: "t" } },
                  { tenantId: "t", rootExecutionId: { $gt: "r0" } },
                ],
              },
            ],
          },
        ],
      ],
      ["sort", [{ tenantId: 1, rootExecutionId: 1 }]],
      ["limit", [3]],
    ]);
  });

  it("are asked for with the held filter alone when the query names nothing", async () => {
    const { world, done } = held([], { limit: 5 });

    await done;

    expect(world.of(Collections.TreeFences, "find")[0]?.args[0]).toStrictEqual({
      $and: [{ holdReason: { $type: "string" } }],
    });
  });

  it("are the rows that hold a hold, a page long, with the cursor of the last shown when more follow", async () => {
    const { done } = held([row("r1"), row("r2", { holdReason: null }), row("r3"), row("r4")], {
      limit: 2,
    });

    const page = await done;

    expect(page.items.map((item) => item.rootExecutionId)).toStrictEqual(["r1", "r3"]);
    expect(page.items[0]).toStrictEqual({
      tenantId: "t",
      rootExecutionId: "r1",
      hold: {
        reason: HoldReason.CheckpointUnreadable,
        heldByBuildId: "b1",
        heldAt: 100,
        liftAt: null,
        holdEpoch: 2,
      },
    });
    expect(page.next).toBe(heldCursorOf({ tenantId: "t", rootExecutionId: "r3" }));
  });

  it("have no cursor on a page that holds no more than its limit", async () => {
    const exact = await held([row("r1"), row("r2")], { limit: 2 }).done;
    expect(Object.keys(exact)).toStrictEqual(["items"]);
    expect(await held([], { limit: 2 }).done).toStrictEqual({ items: [] });
  });
});

describe("the count of a fenced write", () => {
  it("is a real change of the fence document every time, never a no-op the server skips without locking", () => {
    expect(COUNT_CHECK).toStrictEqual({
      $set: { fenceChecks: { $add: [{ $ifNull: ["$fenceChecks", 0] }, 1] } },
    });
  });
});
