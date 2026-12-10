/**
 * agbossjs/agboss#1471, D139 on a recording fake (no server): the roots, threads and executions a scope reaches, and the filter
 * of its documents in a collection — every key the collection and the scope share, any one reaching a document, exactly.
 */
import { DataKey, ErasureAction, ErasureKind, type DataMapCollection } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { Collections } from "../../src/index.js";
import { filterOf, reachOf, type Reach } from "../../src/stores/erasure/erase-reach.js";
import { recordingDb } from "../support/recording-db.js";

type Scope =
  | { kind: typeof ErasureKind.Tenant; tenantId: string }
  | { kind: typeof ErasureKind.Owner; tenantId: string; ownerId: string }
  | { kind: typeof ErasureKind.Thread; tenantId: string; threadId: string };

const TENANT: Scope = { kind: ErasureKind.Tenant, tenantId: "t" };
const OWNER: Scope = { kind: ErasureKind.Owner, tenantId: "t", ownerId: "o" };
const THREAD: Scope = { kind: ErasureKind.Thread, tenantId: "t", threadId: "th" };

const targetOf = (scope: Scope, roots: string[] = []): never =>
  ({ scope, keys: () => Promise.resolve({ roots }) }) as never;
const collectionOf = (keys: DataMapCollection["keys"]): DataMapCollection => ({
  erasure: ErasureAction.Delete,
  keys,
  columns: {},
});
const reach = (extra: Partial<Reach> = {}): Reach => ({
  roots: ["r1"],
  threads: ["th1", "th2"],
  executions: ["r1", "e1"],
  ...extra,
});
const filter = (keys: DataMapCollection["keys"], scope: Scope, found: Reach = reach()) =>
  filterOf(collectionOf(keys), targetOf(scope), found);

describe("what a scope reaches", () => {
  it("is the roots and the ids those roots claimed, each once, for a tenant; no owner record is read", async () => {
    const world = recordingDb({
      [`${Collections.ExecutionIds}.distinct`]: [["e1", "r1", "e2"]],
    });

    const found = await reachOf(world.db as never, targetOf(TENANT, ["r1", "r2"]));

    expect(found).toStrictEqual({
      roots: ["r1", "r2"],
      threads: [],
      executions: ["r1", "r2", "e1", "e2"],
    });
    expect(world.of(Collections.ExecutionIds, "distinct")[0]?.args).toStrictEqual([
      "_id",
      { tenantId: "t", rootExecutionId: { $in: ["r1", "r2"] } },
    ]);
    expect(world.of(Collections.ThreadOwners)).toStrictEqual([]);
  });

  it("asks for no ids when there are no roots", async () => {
    const world = recordingDb();

    const found = await reachOf(world.db as never, targetOf(TENANT, []));

    expect(found.executions).toStrictEqual([]);
    expect(world.of(Collections.ExecutionIds)).toStrictEqual([]);
  });

  it("is, for an owner, the threads the thread-owner records name: texts only, none empty, each once", async () => {
    const world = recordingDb({
      [`${Collections.ThreadOwners}.distinct`]: [["th1", "", 5, null, "th1", "th2"]],
    });

    const found = await reachOf(world.db as never, targetOf(OWNER, []));

    expect(found.threads).toStrictEqual(["th1", "th2"]);
    expect(world.of(Collections.ThreadOwners, "distinct")[0]?.args).toStrictEqual([
      "threadId",
      { tenantId: "t", owner: "o" },
    ]);
  });

  it("reads no owner record for a thread's scope", async () => {
    const world = recordingDb();

    expect((await reachOf(world.db as never, targetOf(THREAD, []))).threads).toStrictEqual([]);
    expect(world.of(Collections.ThreadOwners)).toStrictEqual([]);
  });
});

describe("the filter of a scope's documents", () => {
  it("is the tenant's own key alone for a tenant, the whole collection", () => {
    expect(filter({ [DataKey.Tenant]: "tenantId", [DataKey.Root]: "root" }, TENANT)).toStrictEqual({
      tenantId: "t",
    });
  });

  it("is the owner's key beside the tenant's, and the thread's key beside the tenant's", () => {
    expect(
      filter({ [DataKey.Tenant]: "tenantId", [DataKey.Owner]: "ownerId" }, OWNER),
    ).toStrictEqual({ $and: [{ tenantId: "t" }, { ownerId: "o" }] });
    expect(
      filter({ [DataKey.Tenant]: "tenantId", [DataKey.Thread]: "threadId" }, THREAD),
    ).toStrictEqual({ $and: [{ tenantId: "t" }, { threadId: "th" }] });
  });

  it("is reached through the roots for a tenant whose collection has no tenant key", () => {
    expect(filter({ [DataKey.Root]: "root" }, TENANT)).toStrictEqual({ root: { $in: ["r1"] } });
    expect(filter({ [DataKey.Execution]: "ex" }, TENANT)).toStrictEqual({
      ex: { $in: ["r1", "e1"] },
    });
  });

  it("is undefined where no key of the collection reaches the scope", () => {
    expect(filter({ [DataKey.Tenant]: "tenantId" }, OWNER)).toBeUndefined();
    expect(filter({ [DataKey.Tenant]: "tenantId" }, THREAD)).toBeUndefined();
    expect(filter({}, TENANT)).toBeUndefined();
  });

  it("is reached through the roots, or the executions, of the scope's trees", () => {
    expect(filter({ [DataKey.Tenant]: "tenantId", [DataKey.Root]: "root" }, THREAD)).toStrictEqual({
      $and: [{ tenantId: "t" }, { root: { $in: ["r1"] } }],
    });
    expect(
      filter({ [DataKey.Tenant]: "tenantId", [DataKey.Execution]: "execution" }, THREAD),
    ).toStrictEqual({ $and: [{ tenantId: "t" }, { execution: { $in: ["r1", "e1"] } }] });
  });

  it("is any one of the keys that reach, the scope's own first, and has no tenant clause where the collection has no tenant", () => {
    expect(
      filter(
        { [DataKey.Thread]: "threadId", [DataKey.Root]: "root", [DataKey.Execution]: "ex" },
        THREAD,
      ),
    ).toStrictEqual({
      $or: [{ threadId: "th" }, { root: { $in: ["r1"] } }, { ex: { $in: ["r1", "e1"] } }],
    });
    expect(filter({ [DataKey.Root]: "root" }, THREAD)).toStrictEqual({ root: { $in: ["r1"] } });
  });

  it("reaches an owner's threads where the collection has a thread key: all of them without an owner key", () => {
    expect(
      filter({ [DataKey.Tenant]: "tenantId", [DataKey.Thread]: "threadId" }, OWNER),
    ).toStrictEqual({
      $and: [{ tenantId: "t" }, { threadId: { $in: ["th1", "th2"] } }],
    });
  });

  it("reaches an owner's threads only where the owner is the owner's, nobody's or empty, with an owner key", () => {
    expect(
      filter(
        { [DataKey.Tenant]: "tenantId", [DataKey.Thread]: "threadId", [DataKey.Owner]: "ownerId" },
        OWNER,
      ),
    ).toStrictEqual({
      $and: [
        { tenantId: "t" },
        {
          $or: [
            { ownerId: "o" },
            {
              $and: [{ threadId: { $in: ["th1", "th2"] } }, { ownerId: { $in: ["o", null, ""] } }],
            },
          ],
        },
      ],
    });
  });

  it("reaches the threads of no scope but an owner's: a thread's own scope never widens to its owner's threads", () => {
    expect(
      filter(
        { [DataKey.Tenant]: "tenantId", [DataKey.Thread]: "threadId", [DataKey.Root]: "root" },
        THREAD,
      ),
    ).toStrictEqual({
      $and: [{ tenantId: "t" }, { $or: [{ threadId: "th" }, { root: { $in: ["r1"] } }] }],
    });
  });
});
