/**
 * agbossjs/agboss#1520, #1471 on a real MongoDB: a pause transition hands back the pause as its write kept it. With an
 * actor anonymised, a reassignment in place to that actor writes the pseudonym — in `assignees`, in the record and in
 * `actorIds` — and returns the pseudonym too, never the raw id the plan named; a reassignment to a replacement returns
 * the replacement as inserted (guarded), and an answer by an anonymised actor returns the pseudonym.
 */
import type { ActorKeyring } from "@agboss/core";
import { NO_RECIPIENTS } from "@agboss/core/stores";
import { VirtualClock } from "@agboss/core/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { Collections, MongoPausedExecutionRepository } from "../../src/index.js";
import { bindActorRing } from "../../src/stores/actors/actor-guard.js";
import { emptyAll, testDatabase } from "../support/database.js";
import { NINE, pauseOf, withSeenNow } from "../support/pauses.js";
import { connectionTo } from "../support/stores.js";

const database = testDatabase();
beforeEach(() => emptyAll(database.url()));

const RING = {
  lookupHashesOf: (_tenant: string, id: string) => [`h(${id})`],
  keyChecks: () => ["k1"],
  orgPseudonymOf: (_tenant: string, org: string) => `org(${org})`,
} as never as ActorKeyring;

/** A store whose tenant `default` has `alice` anonymised as `anon:alice`. */
async function anonymised() {
  const connection = connectionTo(database.url());
  bindActorRing(connection, RING);
  await connection.db.collection(Collections.ActorRewrites).insertOne({
    tenantId: "default",
    lookupHash: "h(alice)",
    pseudonym: "anon:alice",
    anonymiseOrgId: false,
    keyChecks: ["k1"],
  });
  return { connection, store: new MongoPausedExecutionRepository(connection, new VirtualClock()) };
}

describe("a transition returns the pause as kept", () => {
  it("a reassignment in place to an anonymised actor: the pseudonym written, indexed and returned", async () => {
    const { connection, store } = await anonymised();
    await store.findOrCreateByStepKey(pauseOf("p"));

    const moved = await store.reassignByTenantIdAndPauseId(
      "default",
      "p",
      await withSeenNow(store, "p", { assignees: ["alice"] }),
      NINE,
      NO_RECIPIENTS,
    );

    expect(moved?.assignees).toEqual(["anon:alice"]);
    const raw = await connection.db.collection(Collections.Pauses).findOne({ pauseId: "p" });
    expect(raw?.assignees).toEqual(["anon:alice"]);
    expect(raw?.actorIds).toContain("anon:alice");
    expect(JSON.stringify(raw)).not.toContain('"alice"');
    expect(await store.findByTenantIdAndPauseId("default", "p")).toEqual(moved);
  });

  it("a reassignment to a replacement returns the replacement as inserted, guarded", async () => {
    const { store } = await anonymised();
    await store.findOrCreateByStepKey(pauseOf("p"));

    const replacement = await store.reassignByTenantIdAndPauseId(
      "default",
      "p",
      await withSeenNow(store, "p", { pauseId: "p-r", assignees: ["alice"] }),
      NINE,
      NO_RECIPIENTS,
    );

    expect(replacement?.pauseId).toBe("p-r");
    expect(replacement?.assignees).toEqual(["anon:alice"]);
    expect(await store.findByTenantIdAndPauseId("default", "p-r")).toEqual(replacement);
  });

  it("an answer by an anonymised actor returns the pseudonym the document holds", async () => {
    const { store } = await anonymised();
    await store.findOrCreateByStepKey(pauseOf("p"));

    const resolved = await store.resolveByTenantIdAndPauseId(
      "default",
      "p",
      { decision: { approved: true }, actor: { id: "alice" } },
      NINE,
      NO_RECIPIENTS,
    );

    expect(resolved?.answer?.actor).toEqual({ id: "anon:alice" });
    expect(await store.findByTenantIdAndPauseId("default", "p")).toEqual(resolved);
  });
});
