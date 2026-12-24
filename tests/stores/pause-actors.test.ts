/**
 * agbossjs/agboss#1471: the actors of a pause's document without a server — the three places that name them (the
 * record, the answer its closing holds, the assignees), guarded on a write so an anonymised actor is never written back,
 * and the ids they name kept as `actorIds`; an update guards what it sets and indexes the document as it will be.
 */
import { PauseStatus } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { bindActorRing } from "../../src/stores/actors/actor-guard.js";
import type { PauseDocument } from "../../src/stores/paused/pause-documents.js";
import {
  guardedPauseParts,
  guardedUpdate,
  openPausesAssignedTo,
  withGuardedActors,
} from "../../src/stores/paused/pause-actors.js";
import { Collections } from "../../src/index.js";
import { recordingDb } from "../support/recording-db.js";

interface Rewrite {
  tenantId: string;
  lookupHash: string;
  pseudonym: string;
  anonymiseOrgId: boolean;
  keyChecks: string[];
}

const SESSION = { id: "session" } as never;
const ALICE: Rewrite = {
  tenantId: "t",
  lookupHash: "h(alice)",
  pseudonym: "anon:1",
  anonymiseOrgId: false,
  keyChecks: ["k1"],
};

/** A database of rewrites, as the write guard reads them. */
function database(rewrites: readonly Rewrite[]) {
  const collection = {
    updateOne: () => Promise.resolve({}),
    findOne: (filter: { tenantId: string; keyChecks?: { $nin: string[] } }) =>
      Promise.resolve(
        rewrites.find(
          (one) =>
            one.tenantId === filter.tenantId &&
            (filter.keyChecks === undefined ||
              !one.keyChecks.some((check) => filter.keyChecks?.$nin.includes(check))),
        ) ?? null,
      ),
    find: (filter: { lookupHash: { $in: string[] } }) => ({
      toArray: () =>
        Promise.resolve(rewrites.filter((one) => filter.lookupHash.$in.includes(one.lookupHash))),
    }),
  };
  const db = { collection: () => collection } as never;
  const ring = {
    lookupHashesOf: (_tenant: string, id: string) => [`h(${id})`],
    keyChecks: () => ["k1"],
    orgPseudonymOf: (_tenant: string, org: string) => `org(${org})`,
  } as never;
  bindActorRing({ db } as never, ring);
  return db;
}

const asked = (assignees: readonly string[], by: string) =>
  JSON.stringify({ assignees, trail: [{ action: "opened", actor: { id: by } }] });
/** A closing with its answer given by `by`; pretty-printed, so a rewrite of it shows as other text. */
const closing = (by: string) =>
  JSON.stringify({ status: "resolved", answer: { decision: 1, actor: { id: by } } }, null, 2);

describe("the parts of a pause a write puts", () => {
  it("are passed through as the same texts when no actor is anonymised, with the ids they name in the order met", async () => {
    const parts = {
      record: asked(["alice"], "bob"),
      closing: closing("carol"),
      assignees: ["dave"],
    };

    const guarded = await guardedPauseParts({ db: database([]), session: SESSION }, "t", parts);

    expect(guarded).toStrictEqual({ ...parts, actorIds: ["alice", "bob", "carol", "dave"] });
  });

  it("have an anonymised actor replaced in the record, in the answer and among the assignees", async () => {
    const guarded = await guardedPauseParts({ db: database([ALICE]), session: SESSION }, "t", {
      record: asked(["alice"], "alice"),
      closing: closing("alice"),
      assignees: ["alice", "dave"],
    });

    expect(JSON.parse(guarded.record)).toStrictEqual({
      assignees: ["anon:1"],
      trail: [{ action: "opened", actor: { id: "anon:1" } }],
    });
    expect(JSON.parse(guarded.closing ?? "")).toStrictEqual({
      status: "resolved",
      answer: { decision: 1, actor: { id: "anon:1" } },
    });
    expect(guarded.assignees).toStrictEqual(["anon:1", "dave"]);
    expect(guarded.actorIds).toStrictEqual(["anon:1", "dave"]);
  });

  it("name no actor of a pause that is still open and has no assignees: none is made up", async () => {
    const guarded = await guardedPauseParts({ db: database([]), session: SESSION }, "t", {
      record: asked([], "bob"),
      closing: null,
      assignees: undefined,
    });

    expect(guarded.closing).toBeNull();
    expect(guarded.assignees).toBeUndefined();
    expect(guarded.actorIds).toStrictEqual(["bob"]);
  });

  it("keep a closing with no answer as it is written", async () => {
    const text = JSON.stringify({ status: "expired" }, null, 2);

    const guarded = await guardedPauseParts({ db: database([ALICE]), session: SESSION }, "t", {
      record: asked([], "bob"),
      closing: text,
      assignees: undefined,
    });

    expect(guarded.closing).toBe(text);
    expect(guarded.actorIds).toStrictEqual(["bob"]);
  });

  it("refuse a closing that is no JSON, naming it", async () => {
    const refused = guardedPauseParts({ db: database([]), session: SESSION }, "t", {
      record: asked([], "bob"),
      closing: "{not json",
      assignees: undefined,
    });

    await expect(refused).rejects.toThrow(/pause closing/u);
  });
});

/** A pause document that is open, asked of `alice`. */
const stored = (assignees = ["alice"]): PauseDocument => ({
  ...{ _id: "t\u0000p", tenantId: "t", pauseId: "p", rootExecutionId: "r", stepKey: "s", seq: 1 },
  ...{ status: PauseStatus.Pending, isSent: false, resolvedAt: null, target: "x" },
  ...{ expiresAt: null, remindAt: null, expiryBound: null },
  ...{ nextPollAt: null, pollClaimedUntil: null, pollClaimToken: null, pollAttempts: null },
  ...{
    pollConsecutiveFailures: null,
    lastPolledAt: null,
    refusedCandidateIds: null,
    shiftedHoldEpoch: null,
  },
  ...{ record: asked(["alice"], "bob"), closing: closing("carol"), assignees },
});

describe("a new pause's document", () => {
  it("holds its guarded parts and the ids they name", async () => {
    const written = await withGuardedActors({ db: database([ALICE]), session: SESSION }, stored());

    expect(written.assignees).toStrictEqual(["anon:1"]);
    expect(JSON.parse(written.record)).toMatchObject({ assignees: ["anon:1"] });
    expect(written.actorIds).toStrictEqual(["anon:1", "bob", "carol"]);
  });

  it("has no assignees field when it has none, not even an undefined one", async () => {
    const document = stored();
    Reflect.set(document, "assignees", undefined);

    const written = await withGuardedActors({ db: database([]), session: SESSION }, document);

    expect(Object.keys(written)).not.toContain("assignees");
    expect(written.actorIds).toStrictEqual(["alice", "bob", "carol"]);
  });
});

describe("an update of a pause", () => {
  const scope = (rewrites: readonly Rewrite[]) => ({ db: database(rewrites), session: SESSION });
  const guardedBy = (
    rewrites: readonly Rewrite[],
    update: Parameters<typeof guardedUpdate>[4],
    assignees = ["alice"],
  ) => guardedUpdate(scope(rewrites).db, SESSION, "t", stored(assignees), update);

  it("that sets none of the actor-bearing fields writes none, and indexes the document as it is stored", async () => {
    const guarded = await guardedBy([], { $set: { isSent: true } });

    expect(guarded.$set).toStrictEqual({
      isSent: true,
      actorIds: ["alice", "bob", "carol"],
    });
  });

  it("that has no $set at all is one that sets only the ids", async () => {
    const guarded = await guardedBy([], { $unset: { remindAt: "" } });

    expect(guarded).toStrictEqual({
      $unset: { remindAt: "" },
      $set: { actorIds: ["alice", "bob", "carol"] },
    });
  });

  it("that sets the record guards it, and keeps the stored closing and assignees in the ids", async () => {
    const guarded = await guardedBy([ALICE], { $set: { record: asked(["alice"], "alice") } });

    const { record, ...rest } = guarded.$set ?? {};
    expect(JSON.parse(String(record))).toMatchObject({ assignees: ["anon:1"] });
    expect(rest).toStrictEqual({ actorIds: ["anon:1", "carol"] });
  });

  it("that sets the closing guards its answer; one that clears it drops the answer's actor from the ids", async () => {
    const answered = await guardedBy([ALICE], { $set: { closing: closing("alice") } });
    const cleared = await guardedBy([], { $set: { closing: null } });

    expect(JSON.parse(String(answered.$set?.closing))).toMatchObject({
      answer: { actor: { id: "anon:1" } },
    });
    expect(answered.$set?.actorIds).toStrictEqual(["anon:1", "bob"]);
    expect(cleared.$set).toStrictEqual({ closing: null, actorIds: ["alice", "bob"] });
  });

  it("that sets the assignees guards them and drops the stored ones from the ids", async () => {
    const guarded = await guardedBy([ALICE], { $set: { assignees: ["alice", "erin"] } });

    expect(guarded.$set?.assignees).toStrictEqual(["anon:1", "erin"]);
    expect(guarded.$set?.actorIds).toStrictEqual(["anon:1", "bob", "carol", "erin"]);
  });

  it("that unsets the assignees drops the stored ones from the ids and keeps the unset", async () => {
    const guarded = await guardedBy([], { $unset: { assignees: "" } }, ["zed"]);

    expect(guarded).toStrictEqual({
      $unset: { assignees: "" },
      $set: { actorIds: ["alice", "bob", "carol"] },
    });
  });
});

describe("the open pauses assigned to an actor", () => {
  it("are the pending ones that name it, in the order they were made, each told whether it is the one assignee", async () => {
    const world = recordingDb({
      [`${Collections.Pauses}.find`]: [
        [
          { pauseId: "p1", assignees: ["a", "a"] },
          { pauseId: "p2", assignees: ["a", "b"] },
          { pauseId: "p3", assignees: ["a"] },
        ],
      ],
    });

    const found = await openPausesAssignedTo(
      world.db.collection(Collections.Pauses) as never,
      "t",
      "a",
    );

    expect(found).toStrictEqual([
      { pauseId: "p1", isSoleAssignee: true },
      { pauseId: "p2", isSoleAssignee: false },
      { pauseId: "p3", isSoleAssignee: true },
    ]);
    expect(world.of(Collections.Pauses, "find")[0]?.args).toStrictEqual([
      { tenantId: "t", status: PauseStatus.Pending, assignees: "a" },
      { projection: { pauseId: 1, assignees: 1 } },
    ]);
    expect(world.of(Collections.Pauses, "sort")[0]?.args).toStrictEqual([{ seq: 1 }]);
  });
});
