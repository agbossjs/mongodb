/**
 * agbossjs/agboss#1471, decision 118 on a recording fake (no server): a store's anonymisation of an actor — the rewrite
 * recorded first with the marker, then the documents the `actorIds` index names rewritten one by one in a transaction each until
 * none names the raw id, and the pseudonym's own pass when the organisation is asked for.
 */
import type { ActorAnonymisation, ActorKeyring } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { Collections } from "../../src/index.js";
import {
  ACTOR_COLLECTIONS,
  anonymisedIn,
  anonymisingActors,
  bindingActorKeyring,
} from "../../src/stores/actors/actor-anonymise.js";
import { actorRingOf } from "../../src/stores/actors/actor-guard.js";
import type { ActorSpec } from "../../src/stores/actors/actor-specs.js";
import { idOf } from "../../src/stores/keys.js";
import { recordingDb, SESSION } from "../support/recording-db.js";

const REWRITE = { lookupHash: "h1", pseudonym: "anon:1", anonymiseOrgId: false, keyChecks: ["kc"] };
const rewritesOf =
  (...seen: unknown[][]) =>
  (tenant: string, actor: string, rewrite: unknown) => {
    seen.push([tenant, actor, rewrite]);
    return [{ ...REWRITE }, { ...REWRITE, lookupHash: "h0" }];
  };
const request = (
  seen: unknown[][] = [],
  rewrite: Partial<typeof REWRITE> = {},
): ActorAnonymisation => ({
  tenantId: "t",
  actorId: "alice",
  keyring: { rewritesOf: rewritesOf(seen), orgPseudonymOf: () => "anon-org" } as never,
  rewrite: { ...REWRITE, ...rewrite },
});
const spec = (collection: string, rewrite: ActorSpec["rewrite"]): ActorSpec => ({
  collection,
  rewrite,
});
const changing: ActorSpec["rewrite"] = () => ({ set: { changed: true }, ids: [] });
const find = (collection: string) => `${collection}.find`;

describe("the anonymisation of an actor", () => {
  it("records the marker and the rewrites under every key first, in one transaction, before any collection is read", async () => {
    const seen: unknown[][] = [];
    const world = recordingDb();

    await anonymisedIn(world.connection as never, [spec("c1", changing)], request(seen));

    expect(seen).toStrictEqual([["t", "alice", { ...REWRITE }]]);
    expect(world.calls.slice(0, 3).map((call) => [call.collection, call.method])).toStrictEqual([
      [Collections.ActorMarkers, "updateOne"],
      [Collections.ActorRewrites, "updateOne"],
      [Collections.ActorRewrites, "updateOne"],
    ]);
    expect(world.calls[3]?.collection).toBe("c1");
    expect(world.of(Collections.ActorMarkers, "updateOne")[0]?.args[0]).toStrictEqual({
      _id: idOf("t", "43"),
    });
    expect(world.of(Collections.ActorRewrites, "updateOne")[1]?.args[0]).toStrictEqual({
      _id: idOf("t", "h0"),
    });
  });

  it("reads the documents that name the raw id, 200 at a time in id order, and drains until none is left", async () => {
    const world = recordingDb({
      [find("c1")]: [[{ _id: "d1" }, { _id: "d2" }], []],
    });

    await anonymisedIn(world.connection as never, [spec("c1", changing)], request());

    const reads = world
      .of("c1")
      .filter((call) => call.method !== "findOne" && call.method !== "updateOne");
    expect(reads.map((call) => [call.method, call.args])).toStrictEqual([
      ["find", [{ tenantId: "t", actorIds: "alice" }, { projection: { _id: 1 } }]],
      ["sort", [{ _id: 1 }]],
      ["limit", [200]],
      ["find", [{ tenantId: "t", actorIds: "alice" }, { projection: { _id: 1 } }]],
      ["sort", [{ _id: 1 }]],
      ["limit", [200]],
    ]);
  });

  it("rewrites each document in a transaction of its own, read again inside it, and counts the ones that changed", async () => {
    const seen: unknown[] = [];
    const world = recordingDb({
      [find("c1")]: [[{ _id: "d1" }, { _id: "d2" }, { _id: "d3" }, { _id: "d4" }], []],
      "c1.findOne": [{ _id: "d1", v: 1 }, null, { _id: "d3", v: 3 }, { _id: "d4", v: 4 }],
    });
    const rewrite: ActorSpec["rewrite"] = (document) => {
      seen.push(document._id);
      return document._id === "d3"
        ? { set: {}, ids: [] }
        : { set: { moved: document._id }, ids: [] };
    };

    const counts = await anonymisedIn(world.connection as never, [spec("c1", rewrite)], request());

    expect(counts).toStrictEqual({ c1: 2 });
    expect(seen).toStrictEqual(["d1", "d3", "d4"]);
    expect(world.of("c1", "findOne").map((call) => call.args)).toStrictEqual(
      ["d1", "d2", "d3", "d4"].map((id) => [{ _id: id }, { session: SESSION }]),
    );
    expect(world.of("c1", "updateOne").map((call) => call.args)).toStrictEqual([
      [{ _id: "d1" }, { $set: { moved: "d1" } }, { session: SESSION }],
      [{ _id: "d4" }, { $set: { moved: "d4" } }, { session: SESSION }],
    ]);
  });

  it("counts by collection, in the order of the specs, none for a collection that names the actor nowhere", async () => {
    const world = recordingDb({
      [find("c2")]: [[{ _id: "d1" }], []],
      "c2.findOne": [{ _id: "d1" }],
    });

    const counts = await anonymisedIn(
      world.connection as never,
      [spec("c1", changing), spec("c2", changing)],
      request(),
    );

    expect(Object.entries(counts)).toStrictEqual([
      ["c1", 0],
      ["c2", 1],
    ]);
  });

  it("goes through the pseudonym too when the organisation is asked for, paging after the last id, and counts none of it", async () => {
    const world = recordingDb({
      [find("c1")]: [[], [{ _id: "p1" }, { _id: "p2" }], [{ _id: "p3" }], []],
      "c1.findOne": [{ _id: "p1" }, { _id: "p2" }, { _id: "p3" }],
    });

    const counts = await anonymisedIn(
      world.connection as never,
      [spec("c1", changing)],
      request([], { anonymiseOrgId: true }),
    );

    expect(counts).toStrictEqual({ c1: 0 });
    expect(world.of("c1", "find").map((call) => call.args[0])).toStrictEqual([
      { tenantId: "t", actorIds: "alice" },
      { tenantId: "t", actorIds: "anon:1" },
      { tenantId: "t", actorIds: "anon:1", _id: { $gt: "p2" } },
      { tenantId: "t", actorIds: "anon:1", _id: { $gt: "p3" } },
    ]);
    expect(world.of("c1", "updateOne")).toHaveLength(3);
  });

  it("goes through the raw id alone when the organisation is not asked for", async () => {
    const world = recordingDb();

    await anonymisedIn(world.connection as never, [spec("c1", changing)], request());

    expect(world.of("c1", "find")).toHaveLength(1);
  });
});

describe("a store's anonymisation and its key", () => {
  it("binds the key ring to the store's own database handle, and unbinds it", () => {
    const world = recordingDb();
    const keyring = { keyChecks: () => [] } as unknown as ActorKeyring;

    bindingActorKeyring(() => world.connection as never)(keyring);
    expect(actorRingOf(world.db as never)).toBe(keyring);

    bindingActorKeyring(() => world.connection as never)(undefined);
    expect(actorRingOf(world.db as never)).toBeUndefined();
  });

  it("anonymises the collections of the store it is named for", async () => {
    const names = async (store: keyof typeof ACTOR_COLLECTIONS) =>
      Object.keys(
        await anonymisingActors(() => recordingDb().connection as never, store)(request()),
      );

    expect(await names("history")).toStrictEqual([Collections.ExecutionHistory]);
    expect(await names("pauses")).toStrictEqual([
      Collections.Pauses,
      Collections.PauseNotices,
      Collections.PausedExecutions,
    ]);
    expect(await names("records")).toStrictEqual([
      Collections.PauseAnswers,
      Collections.ThreadStatusTransitions,
    ]);
  });
});
