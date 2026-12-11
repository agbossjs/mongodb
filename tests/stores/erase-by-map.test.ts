/**
 * agbossjs/agboss#1469, #1471 on a recording fake (no server): what an erasure by a store's data map does to each collection —
 * deletes, tombstones or clears the documents the scope selects, keeps a `Keep` collection, reports a collection no key reaches,
 * takes a parent's children with it, and leaves the collections that say which threads an owner holds for last.
 */
import {
  DataKey,
  DataKind,
  ErasureAction,
  ErasureKind,
  type DataMap,
  type DataMapCollection,
} from "@agboss/core";
import { describe, expect, it } from "vitest";
import { erasedByMap } from "../../src/stores/erasure/erase-by-map.js";
import { recordingDb, SESSION } from "../support/recording-db.js";

const TENANT = { kind: ErasureKind.Tenant, tenantId: "t" } as const;
const OWNER = { kind: ErasureKind.Owner, tenantId: "t", ownerId: "o" } as const;
const target = (scope: typeof TENANT | typeof OWNER): never =>
  ({ scope, keys: () => Promise.resolve({ roots: [] }) }) as never;

const collection = (
  erasure: ErasureAction,
  keys: DataMapCollection["keys"],
  columns: DataMapCollection["columns"] = {},
): DataMapCollection => ({ erasure, keys, columns });
const byTenant = { [DataKey.Tenant]: "tenantId" };
const erase = (
  map: DataMap,
  script: Record<string, unknown[]> = {},
  scope: typeof TENANT | typeof OWNER = TENANT,
) => {
  const world = recordingDb(script);
  return { world, done: erasedByMap(world.connection as never, map, target(scope)) };
};

describe("an erasure by a data map", () => {
  it("deletes the documents the tenant's key selects, counting them, and keeps what a `Keep` collection holds", async () => {
    const { world, done } = erase(
      {
        collections: {
          plain: collection(ErasureAction.Delete, byTenant),
          kept: collection(ErasureAction.Keep, byTenant),
        },
      },
      { "plain.deleteMany": [{ deletedCount: 2 }] },
    );

    expect(await done).toStrictEqual({
      erased: { plain: 2 },
      tombstoned: {},
      cleared: {},
      notSelected: [],
    });
    expect(world.calls).toStrictEqual([
      { collection: "plain", method: "deleteMany", args: [{ tenantId: "t" }] },
    ]);
  });

  it("nulls the payload fields only, of a tombstoned and of a cleared collection, and counts what changed", async () => {
    const columns = { text: DataKind.Payload, id: DataKind.None, note: DataKind.Payload };
    const { world, done } = erase(
      {
        collections: {
          stone: collection(ErasureAction.PayloadTombstone, byTenant, columns),
          clear: collection(ErasureAction.ClearField, byTenant, columns),
        },
      },
      { "stone.updateMany": [{ modifiedCount: 3 }], "clear.updateMany": [{ modifiedCount: 1 }] },
    );

    expect(await done).toStrictEqual({
      erased: {},
      tombstoned: { stone: 3 },
      cleared: { clear: 1 },
      notSelected: [],
    });
    expect(world.of("stone", "updateMany")[0]?.args).toStrictEqual([
      { tenantId: "t" },
      { $set: { text: null, note: null } },
    ]);
  });

  it("reports a collection no key reaches, whatever its action, and touches nothing of it", async () => {
    const { world, done } = erase({
      collections: {
        lost: collection(ErasureAction.Delete, {}),
        lostStone: collection(ErasureAction.PayloadTombstone, {}),
        lostClear: collection(ErasureAction.ClearField, {}),
      },
    });

    expect(await done).toStrictEqual({
      erased: {},
      tombstoned: {},
      cleared: {},
      notSelected: ["lost", "lostStone", "lostClear"],
    });
    expect(world.calls).toStrictEqual([]);
  });

  it("leaves the collections that say which threads an owner holds for last", async () => {
    const holder = { [DataKey.Owner]: "owner", [DataKey.Thread]: "thread" };
    const { world, done } = erase(
      {
        collections: {
          holder: collection(ErasureAction.Delete, holder),
          ownerOnly: collection(ErasureAction.Delete, { [DataKey.Owner]: "owner" }),
          threadOnly: collection(ErasureAction.Delete, { [DataKey.Thread]: "thread" }),
          other: collection(ErasureAction.Delete, { [DataKey.Owner]: "o2" }),
        },
      },
      { "holder.deleteMany": [{ deletedCount: 1 }] },
      OWNER,
    );

    await done;

    expect(
      world.calls.map((call) => call.collection).filter((name) => name !== "agboss_thread_owners"),
    ).toStrictEqual(["ownerOnly", "threadOnly", "other", "holder"]);
  });
});

describe("a parent and its children", () => {
  const map: DataMap = {
    collections: {
      agboss_pauses: collection(ErasureAction.Delete, byTenant),
      agboss_pause_notices: collection(ErasureAction.Delete, {}),
    },
  };

  it("go together in one transaction, the children first, and are counted by what each lost", async () => {
    const { world, done } = erase(map, {
      "agboss_pauses.find": [[{ _id: "p1", tenantId: "t", pauseId: "a" }], []],
      "agboss_pause_notices.deleteMany": [{ deletedCount: 4 }],
      "agboss_pauses.deleteMany": [{ deletedCount: 1 }],
    });

    expect(await done).toStrictEqual({
      erased: { agboss_pauses: 1, agboss_pause_notices: 4 },
      tombstoned: {},
      cleared: {},
      notSelected: [],
    });
    expect(world.of("agboss_pauses", "find")[0]?.args[0]).toStrictEqual({ tenantId: "t" });
    expect(world.of("agboss_pause_notices", "deleteMany")[0]?.args[1]).toStrictEqual({
      session: SESSION,
    });
  });

  it("count none for a parent with nothing to erase, naming it all the same", async () => {
    const { done } = erase(map);

    expect((await done).erased).toStrictEqual({ agboss_pauses: 0, agboss_pause_notices: 0 });
  });

  it("a child the scope reaches only through its parent is selected, not reported", async () => {
    const { done } = erase({
      collections: {
        agboss_pauses: collection(ErasureAction.Delete, byTenant),
        agboss_pause_notices: collection(ErasureAction.Delete, {}),
      },
    });

    expect((await done).notSelected).toStrictEqual([]);
  });

  it("a child that does not delete is reported in no count of what was erased when it is reached through its parent", async () => {
    const { world, done } = erase({
      collections: {
        agboss_pauses: collection(ErasureAction.Delete, byTenant),
        agboss_pause_notices: collection(ErasureAction.ClearField, {}),
      },
    });

    const outcome = await done;

    expect(outcome).toStrictEqual({
      erased: { agboss_pauses: 0 },
      tombstoned: {},
      cleared: {},
      notSelected: [],
    });
    expect(world.of("agboss_pause_notices")).toStrictEqual([]);
  });

  it("a child whose parent the scope does not reach is reported with it", async () => {
    const { world, done } = erase({
      collections: {
        agboss_pauses: collection(ErasureAction.Delete, {}),
        agboss_pause_notices: collection(ErasureAction.Delete, {}),
      },
    });

    expect((await done).notSelected).toStrictEqual(["agboss_pauses", "agboss_pause_notices"]);
    expect(world.calls).toStrictEqual([]);
  });

  it("a child whose parent is not in the map is not taken with any other parent, and is reported", async () => {
    const { world, done } = erase(
      {
        collections: {
          agboss_a2a_tasks: collection(ErasureAction.Delete, byTenant),
          agboss_pause_notices: collection(ErasureAction.Delete, {}),
        },
      },
      { "agboss_a2a_tasks.deleteMany": [{ deletedCount: 2 }] },
    );

    expect(await done).toMatchObject({
      erased: { agboss_a2a_tasks: 2 },
      notSelected: ["agboss_pause_notices"],
    });
    expect(world.of("agboss_a2a_tasks", "deleteMany")[0]?.args).toStrictEqual([{ tenantId: "t" }]);
  });

  it("a parent that has no children in the map is deleted on its own, by one command", async () => {
    const { world, done } = erase(
      { collections: { agboss_pauses: collection(ErasureAction.Delete, byTenant) } },
      { "agboss_pauses.deleteMany": [{ deletedCount: 5 }] },
    );

    expect((await done).erased).toStrictEqual({ agboss_pauses: 5 });
    expect(world.calls).toStrictEqual([
      { collection: "agboss_pauses", method: "deleteMany", args: [{ tenantId: "t" }] },
    ]);
  });
});
