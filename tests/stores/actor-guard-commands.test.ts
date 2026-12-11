/**
 * agbossjs/agboss#1471, decision 118 on a recording fake (no server): the write guard of the actor-bearing stores — the key ring
 * bound per database handle, the markers a write that names an actor touches (one per bucket of the raw id), and what the guard
 * reads in the write's own transaction before it replaces an anonymised actor.
 */
import { ActorKeyMismatchError, ActorKeyMissingError, ActorShape } from "@agboss/core/stores";
import type { ActorKeyring } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { Collections } from "../../src/index.js";
import {
  actorRingOf,
  bindActorRing,
  guardedActors,
  guardedJson,
  touchedMarkers,
} from "../../src/stores/actors/actor-guard.js";
import { idOf } from "../../src/stores/keys.js";
import { recordingDb, SESSION } from "../support/recording-db.js";

const ring = (extra: Partial<Record<string, unknown>> = {}): ActorKeyring =>
  ({
    keyChecks: () => ["kc"],
    lookupHashesOf: (_tenant: string, id: string) => [`new:${id}`, `old:${id}`],
    orgPseudonymOf: (_tenant: string, org: string) => `anon-org:${org}`,
    ...extra,
  }) as never;
const bound = (world: ReturnType<typeof recordingDb>, keyring: ActorKeyring | undefined) => {
  bindActorRing({ db: world.db } as never, keyring);
};
const rewritesFind = `${Collections.ActorRewrites}.find`;
const rewritesFindOne = `${Collections.ActorRewrites}.findOne`;

describe("the key ring of a database handle", () => {
  it("is bound to the handle, read back for it alone, and unbound with none", () => {
    const one = recordingDb();
    const other = recordingDb();
    const keyring = ring();

    bound(one, keyring);

    expect(actorRingOf(one.db as never)).toBe(keyring);
    expect(actorRingOf(other.db as never)).toBeUndefined();
    bound(one, undefined);
    expect(actorRingOf(one.db as never)).toBeUndefined();
  });

  it("is replaced by the next one bound", () => {
    const world = recordingDb();
    const second = ring();

    bound(world, ring());
    bound(world, second);

    expect(actorRingOf(world.db as never)).toBe(second);
  });
});

describe("the markers a write that names an actor touches", () => {
  const touch = async (ids: string[]) => {
    const world = recordingDb();
    await touchedMarkers({ db: world.db as never, session: SESSION as never }, "t", ids);
    return world.of(Collections.ActorMarkers, "updateOne").map((call) => call.args);
  };

  it("are one upsert per bucket of the raw id's digest, in the session", async () => {
    expect(await touch(["alice", "bob"])).toStrictEqual([
      [
        { _id: idOf("t", "43") },
        { $set: { tenantId: "t", bucket: 43 }, $inc: { touches: 1 } },
        { upsert: true, session: SESSION },
      ],
      [
        { _id: idOf("t", "1") },
        { $set: { tenantId: "t", bucket: 1 }, $inc: { touches: 1 } },
        { upsert: true, session: SESSION },
      ],
    ]);
  });

  it("meet once on a bucket two ids share, and on none for no id", async () => {
    expect(await touch(["eve", "heidi"])).toHaveLength(1);
    expect(await touch([])).toStrictEqual([]);
    expect((await touch(["mallory"]))[0]?.[0]).toStrictEqual({ _id: idOf("t", "0") });
  });
});

describe("the guard of a stored value", () => {
  const scopeOf = (world: ReturnType<typeof recordingDb>) => ({
    db: world.db as never,
    session: SESSION as never,
  });
  const pause = { assignees: ["alice"], trail: [{ actor: { id: "alice", orgId: "acme" } }] };
  const row = (extra: Record<string, unknown> = {}) => ({
    ...{ lookupHash: "new:alice", pseudonym: "anon:1", anonymiseOrgId: false },
    ...extra,
  });

  it("returns a value that names no actor as it is, touching and reading nothing", async () => {
    const world = recordingDb();
    const value = { assignees: [] };

    expect(await guardedActors(scopeOf(world), "t", ActorShape.Pause, value)).toBe(value);
    expect(world.calls).toStrictEqual([]);
  });

  it("touches the markers, then asks whether the tenant holds any rewrite, and returns the value when it holds none", async () => {
    const world = recordingDb();

    expect(await guardedActors(scopeOf(world), "t", ActorShape.Pause, pause)).toBe(pause);

    expect(world.of(Collections.ActorMarkers, "updateOne")).toHaveLength(1);
    expect(
      world.of(Collections.ActorRewrites).map((call) => [call.method, call.args]),
    ).toStrictEqual([
      ["findOne", [{ tenantId: "t" }, { session: SESSION, projection: { _id: 1 } }]],
    ]);
  });

  it("fails closed when the tenant holds a rewrite and no key is bound", async () => {
    const world = recordingDb({ [rewritesFindOne]: [{ _id: "x" }] });
    bound(world, undefined);

    await expect(
      guardedActors(scopeOf(world), "t", ActorShape.Pause, pause),
    ).rejects.toBeInstanceOf(ActorKeyMissingError);
  });

  it("fails closed when a rewrite is there that none of the ring's checks reads", async () => {
    const world = recordingDb({ [rewritesFindOne]: [{ _id: "x" }, { _id: "y" }] });
    bound(world, ring());

    await expect(
      guardedActors(scopeOf(world), "t", ActorShape.Pause, pause),
    ).rejects.toBeInstanceOf(ActorKeyMismatchError);
    expect(world.of(Collections.ActorRewrites, "findOne")[1]?.args).toStrictEqual([
      { tenantId: "t", keyChecks: { $nin: ["kc"] } },
      { session: SESSION, projection: { _id: 1 } },
    ]);
  });

  it("looks the rewrites up by every hash of the ids the value names, and replaces the actor with the pseudonym", async () => {
    const world = recordingDb({
      [rewritesFindOne]: [{ _id: "x" }, null],
      [rewritesFind]: [[row()]],
    });
    bound(world, ring());

    const guarded = await guardedActors(scopeOf(world), "t", ActorShape.Pause, pause);

    expect(world.of(Collections.ActorRewrites, "find")[0]?.args).toStrictEqual([
      { tenantId: "t", lookupHash: { $in: ["new:alice", "old:alice"] } },
      { session: SESSION },
    ]);
    expect(guarded).toStrictEqual({
      assignees: ["anon:1"],
      trail: [{ actor: { id: "anon:1", orgId: "acme" } }],
    });
  });

  it("takes the current key's rewrite before the previous one's, and the previous one's when it is the only one", async () => {
    const both = recordingDb({
      [rewritesFindOne]: [{ _id: "x" }, null],
      [rewritesFind]: [[row({ lookupHash: "old:alice", pseudonym: "old-pseud" }), row()]],
    });
    bound(both, ring());
    expect(
      await guardedActors(scopeOf(both), "t", ActorShape.Pause, { assignees: ["alice"] }),
    ).toStrictEqual({ assignees: ["anon:1"] });

    const previous = recordingDb({
      [rewritesFindOne]: [{ _id: "x" }, null],
      [rewritesFind]: [[row({ lookupHash: "old:alice", pseudonym: "old-pseud" })]],
    });
    bound(previous, ring());
    expect(
      await guardedActors(scopeOf(previous), "t", ActorShape.Pause, { assignees: ["alice"] }),
    ).toStrictEqual({ assignees: ["old-pseud"] });
  });

  it("replaces the organisation only for a rewrite that asks for it", async () => {
    const world = recordingDb({
      [rewritesFindOne]: [{ _id: "x" }, null],
      [rewritesFind]: [[row({ anonymiseOrgId: true })]],
    });
    bound(world, ring());

    expect(await guardedActors(scopeOf(world), "t", ActorShape.Pause, pause)).toStrictEqual({
      assignees: ["anon:1"],
      trail: [{ actor: { id: "anon:1", orgId: "anon-org:acme" } }],
    });
  });

  it("returns the value untouched when the ring has no hash for its ids: no rewrite can match an empty list", async () => {
    const world = recordingDb({ [rewritesFindOne]: [{ _id: "x" }, null] });
    bound(world, ring({ lookupHashesOf: () => [] }));

    expect(await guardedActors(scopeOf(world), "t", ActorShape.Pause, pause)).toStrictEqual(pause);
    expect(world.of(Collections.ActorRewrites, "find")[0]?.args[0]).toStrictEqual({
      tenantId: "t",
      lookupHash: { $in: [] },
    });
  });

  it("leaves an actor with no rewrite as it is", async () => {
    const world = recordingDb({ [rewritesFindOne]: [{ _id: "x" }, null], [rewritesFind]: [[]] });
    bound(world, ring());

    expect(
      await guardedActors(scopeOf(world), "t", ActorShape.Pause, { assignees: ["bob"] }),
    ).toStrictEqual({ assignees: ["bob"] });
  });
});

describe("the guarded JSON text of a stored value", () => {
  const scopeOf = (world: ReturnType<typeof recordingDb>) => ({
    db: world.db as never,
    session: SESSION as never,
  });

  it("keeps the text as it was written when no rewrite touched it, naming the ids it holds", async () => {
    const world = recordingDb();
    const text = '{ "assignees": [ "bob" ] }';

    expect(await guardedJson(scopeOf(world), "t", ActorShape.Pause, text)).toStrictEqual({
      text,
      ids: ["bob"],
    });
  });

  it("is the rewritten value's JSON, and the ids it holds after the guard, when a rewrite touched it", async () => {
    const world = recordingDb({
      [rewritesFindOne]: [{ _id: "x" }, null],
      [rewritesFind]: [[{ lookupHash: "new:alice", pseudonym: "anon:1", anonymiseOrgId: false }]],
    });
    bound(world, ring());

    expect(
      await guardedJson(scopeOf(world), "t", ActorShape.Pause, '{ "assignees": ["alice"] }'),
    ).toStrictEqual({ text: '{"assignees":["anon:1"]}', ids: ["anon:1"] });
  });

  it("refuses a text that is no JSON, naming the shape", async () => {
    const world = recordingDb();

    await expect(guardedJson(scopeOf(world), "t", ActorShape.Pause, "{nope")).rejects.toThrow(
      /stored pause/u,
    );
  });
});
