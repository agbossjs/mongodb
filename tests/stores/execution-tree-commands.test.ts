/**
 * agbossjs/agboss#265, #1471 on a recording fake (no server): the commands the execution tree store sends — one upsert of a key
 * inside the erased check's transaction, a duplicate key read as another instance's win, the value read back, the delete of a tree.
 */
import { describe, expect, it } from "vitest";
import { Collections, MongoExecutionTreeRepository } from "../../src/index.js";
import { idOf, treeIdOf } from "../../src/stores/keys.js";
import { recordingDb, SESSION, type RecordingDb } from "../support/recording-db.js";

const TREE = { tenantId: "t", rootExecutionId: "r" };
const repositoryOn = (world: RecordingDb) =>
  new MongoExecutionTreeRepository(world.connection as never);
const keys = Collections.ExecutionTreeKeys;

describe("saving a key of a tree", () => {
  it("is one upsert of the key with its value as JSON, in the session of the erased check's transaction", async () => {
    const world = recordingDb({ [`${keys}.updateOne`]: [{ upsertedCount: 1 }] });

    expect(await repositoryOn(world).saveIfAbsentInTree(TREE, "k", { a: [1, "two\u0000"] })).toBe(
      true,
    );

    expect(world.of(keys, "updateOne")[0]?.args).toStrictEqual([
      { _id: idOf("t", "r", "k") },
      {
        $setOnInsert: {
          ...{ _id: idOf("t", "r", "k"), tenantId: "t", rootExecutionId: "r" },
          value: JSON.stringify({ a: [1, "two\u0000"] }),
        },
      },
      { upsert: true, session: SESSION },
    ]);
    expect(world.of(Collections.TreeFences, "updateOne")[0]?.args[0]).toStrictEqual({
      _id: treeIdOf("t", "r"),
    });
    expect(world.calls[0]?.collection).toBe(Collections.TreeFences);
  });

  it("is false for a key that was there: nothing was inserted", async () => {
    const world = recordingDb({ [`${keys}.updateOne`]: [{ upsertedCount: 0 }] });

    expect(await repositoryOn(world).saveIfAbsentInTree(TREE, "k", 1)).toBe(false);
  });

  it("is false when another instance saved the key at the same time: a duplicate key is its win", async () => {
    const duplicate = Object.assign(new Error("E11000"), { code: 11000 });
    const world = recordingDb({ [`${keys}.updateOne`]: [duplicate] });

    expect(await repositoryOn(world).saveIfAbsentInTree(TREE, "k", 1)).toBe(false);
  });

  it("is the error of anything else", async () => {
    const down = new Error("connection reset");
    const world = recordingDb({ [`${keys}.updateOne`]: [down] });

    await expect(repositoryOn(world).saveIfAbsentInTree(TREE, "k", 1)).rejects.toBe(down);
  });

  it("is refused for an erased tree as a write of the key, naming it, and writes nothing", async () => {
    const world = recordingDb({
      [`${Collections.TreeFences}.findOne`]: [{ erasedAt: new Date(5) }],
    });

    await expect(repositoryOn(world).saveIfAbsentInTree(TREE, "k", 1)).rejects.toMatchObject({
      scopeKey: "executionTree.saveIfAbsent",
      effect: "executionTree.saveIfAbsent",
      tenantId: "t",
    });
    expect(world.of(keys)).toStrictEqual([]);
  });
});

describe("reading and deleting the keys of a tree", () => {
  it("reads the value of a key by its id and parses it back, or none for a key that is not there", async () => {
    const world = recordingDb({ [`${keys}.findOne`]: [{ value: '{"a":[1,"x"]}' }, null] });
    const store = repositoryOn(world);

    expect(await store.findByIdInTree(TREE, "k")).toStrictEqual({ a: [1, "x"] });
    expect(await store.findByIdInTree(TREE, "none")).toBeUndefined();
    expect(world.of(keys, "findOne")[0]?.args).toStrictEqual([{ _id: idOf("t", "r", "k") }]);
  });

  it("refuses a stored value that is no document of its kind, naming what it is", async () => {
    const world = recordingDb({ [`${keys}.findOne`]: [{ value: 5 }, { value: "{nope" }] });
    const store = repositoryOn(world);

    await expect(store.findByIdInTree(TREE, "k")).rejects.toThrow(/execution tree value/u);
    await expect(store.findByIdInTree(TREE, "k")).rejects.toThrow(/execution tree value/u);
  });

  it("deletes every key of the tree of the tenant, and no other", async () => {
    const world = recordingDb();

    await repositoryOn(world).deleteAllInTree(TREE);

    expect(world.of(keys, "deleteMany")[0]?.args).toStrictEqual([
      { tenantId: "t", rootExecutionId: "r" },
    ]);
  });
});
