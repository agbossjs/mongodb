import { ActorKeyMismatchError, ActorKeyMissingError, ActorShape } from "@agboss/core/stores";
import type { ActorKeyring } from "@agboss/core";
import type { Db } from "mongodb";
import { describe, expect, it } from "vitest";
import {
  actorRingOf,
  bindActorRing,
  guardedActors,
  guardedJson,
  touchedMarkers,
} from "../../src/stores/actors/actor-guard.js";

/**
 * agbossjs/agboss#1471: the write guard over a fake database of rewrites (no server): a tenant with no rewrite is passed through
 * untouched, one with a rewrite and no key fails closed, one with a rewrite no key matches too, and an anonymised actor is
 * replaced by its pseudonym.
 */
interface Rewrite {
  tenantId: string;
  lookupHash: string;
  pseudonym: string;
  anonymiseOrgId: boolean;
  keyChecks: string[];
}

const SESSION = { id: "session" } as never;
/** The marker documents written, by `_id`: what a guarded write and an anonymisation meet on. */
const touched: string[] = [];

function database(rewrites: readonly Rewrite[]): Db {
  const collection = {
    updateOne: (filter: { _id: string }) => {
      touched.push(filter._id);
      return Promise.resolve({});
    },
    findOne: (filter: { tenantId: string; keyChecks?: { $nin: string[] } }) => {
      const found = rewrites.find(
        (one) =>
          one.tenantId === filter.tenantId &&
          (filter.keyChecks === undefined ||
            !one.keyChecks.some((check) => filter.keyChecks?.$nin.includes(check))),
      );
      return Promise.resolve(found ?? null);
    },
    find: (filter: { lookupHash: { $in: string[] } }) => ({
      toArray: () =>
        Promise.resolve(rewrites.filter((one) => filter.lookupHash.$in.includes(one.lookupHash))),
    }),
  };
  return { collection: () => collection } as never;
}

const ring = (checks: string[]): ActorKeyring =>
  ({
    lookupHashesOf: (_tenant: string, id: string) => [`h(${id})`],
    keyChecks: () => checks,
    orgPseudonymOf: (_tenant: string, org: string) => `org(${org})`,
  }) as never;

const ALICE: Rewrite = {
  tenantId: "t",
  lookupHash: "h(alice)",
  pseudonym: "anon:1",
  anonymiseOrgId: false,
  keyChecks: ["k1"],
};

describe("the actor write guard", () => {
  it("passes a tenant with no rewrite through, the same value, and needs no key", async () => {
    const value = { assignees: ["alice"] };

    expect(
      await guardedActors({ db: database([]), session: SESSION }, "t", ActorShape.Pause, value),
    ).toBe(value);
  });

  it("fails closed with no key once the tenant has a rewrite", async () => {
    const db = database([ALICE]);
    expect(actorRingOf(db)).toBeUndefined();

    await expect(
      guardedActors({ db, session: SESSION }, "t", ActorShape.Pause, { assignees: ["alice"] }),
    ).rejects.toBeInstanceOf(ActorKeyMissingError);
  });

  it("fails closed when no key it holds matches a rewrite", async () => {
    const db = database([ALICE]);
    bindActorRing({ db } as never, ring(["k2"]));

    await expect(
      guardedActors({ db, session: SESSION }, "t", ActorShape.Pause, { assignees: ["alice"] }),
    ).rejects.toBeInstanceOf(ActorKeyMismatchError);
  });

  it("replaces an anonymised actor and keeps the text of an untouched value", async () => {
    const db = database([ALICE]);
    bindActorRing({ db } as never, ring(["k1"]));

    const written = await guardedJson(
      { db, session: SESSION },
      "t",
      ActorShape.Pause,
      JSON.stringify({ assignees: ["alice", "bob"] }),
    );

    expect(JSON.parse(written.text)).toEqual({ assignees: ["anon:1", "bob"] });
    expect([...written.ids].sort()).toEqual(["anon:1", "bob"]);
  });

  it("writes a marker for the actors it names before it reads the rewrites, and none for a value with no actor", async () => {
    touched.length = 0;
    const db = database([]);

    await guardedActors({ db, session: SESSION }, "t", ActorShape.Pause, { assignees: [] });
    expect(touched).toEqual([]);

    await guardedActors({ db, session: SESSION }, "t", ActorShape.Pause, { assignees: ["alice"] });
    await guardedActors({ db, session: SESSION }, "t", ActorShape.Pause, { assignees: ["alice"] });
    expect(touched).toHaveLength(2);
    expect(touched[0]).toBe(touched[1]);
  });

  it("an anonymisation's marker is the one a write that names the raw actor writes", async () => {
    touched.length = 0;
    const db = database([]);

    await touchedMarkers({ db, session: SESSION }, "t", ["alice"]);
    await guardedActors({ db, session: SESSION }, "t", ActorShape.Transition, "alice");

    expect(touched[0]).toBe(touched[1]);
  });
});
