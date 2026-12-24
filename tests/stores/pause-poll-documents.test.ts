/**
 * agbossjs/agboss#1492 and #1458 on the pause's document, on a recording fake (no server): the poll
 * and hold fields written as fields of their own (`null` when none, so the due scan's partial index
 * holds only a scheduled poll), laid over the record when read, never in the record's text; the
 * compare-and-set filters of the claim, the reschedule, the release and the resolve; the due scan's
 * keyset and order.
 */
import { PauseResolution, PauseStatus, type PauseRecord } from "@agboss/core";
import {
  claimPollChange,
  holdShiftChange,
  markSentChange,
  reschedulePollChange,
  resolveOnPollChange,
} from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import {
  fieldsOf,
  pauseOfDocument,
  writtenFieldsOf,
} from "../../src/stores/paused/pause-documents.js";
import {
  claimedAndOpenAt,
  claimedBy,
  pollDueAt,
  unshiftedFor,
} from "../../src/stores/paused/pause-guards.js";
import { dueForPoll } from "../../src/stores/paused/pause-poll-scans.js";
import { pauseOf } from "../support/pauses.js";

/** What a change that did not happen reads as: a pause no assertion below matches. */
const ABSENT = pauseOf("absent");
const NINE = new Date("2026-01-05T09:00:00.000Z");
const TEN = new Date("2026-01-05T10:00:00.000Z");
const ELEVEN = new Date("2026-01-05T11:00:00.000Z");

/** A document as the store holds it for `pause`: its record's text without the poll fields, the fields beside. */
function documentOf(pause: PauseRecord): Record<string, unknown> {
  const { $set } = writtenFieldsOf(pauseOf(pause.pauseId, pause.stepKey), pause) as {
    $set: Record<string, unknown>;
  };
  return {
    ...$set,
    record: JSON.stringify(
      Object.fromEntries(
        Object.entries(pauseOf(pause.pauseId, pause.stepKey)).map(([k, v]) => [k, v]),
      ),
    ),
    closing: $set.closing ?? null,
  };
}

describe("agbossjs/agboss#1492: a pause's poll in its document", () => {
  const sent = (): PauseRecord =>
    markSentChange(pauseOf("p"), { listeners: [] }, "ref-1", TEN).pause;

  it("a send that schedules a poll writes nextPollAt as a date and every other poll field as null", () => {
    expect(fieldsOf(sent())).toMatchObject({
      nextPollAt: TEN,
      pollClaimedUntil: null,
      pollClaimToken: null,
      pollAttempts: null,
      pollConsecutiveFailures: null,
      lastPolledAt: null,
      refusedCandidateIds: null,
      shiftedHoldEpoch: null,
    });
  });

  it("a claim writes the token, the time and one more attempt", () => {
    const claimed = claimPollChange(sent(), TEN, { token: "tok", until: ELEVEN })?.pause;
    expect(claimed).toBeDefined();
    expect(fieldsOf(claimed ?? ABSENT)).toMatchObject({
      pollClaimedUntil: ELEVEN,
      pollClaimToken: "tok",
      pollAttempts: 1,
    });
  });

  it("a reschedule gives the claim back, keeps the reference and writes the failures", () => {
    const claimed = claimPollChange(sent(), TEN, { token: "tok", until: ELEVEN })?.pause ?? ABSENT;
    const next =
      reschedulePollChange(claimed, "tok", {
        at: TEN,
        nextPollAt: ELEVEN,
        failures: 2,
      })?.pause ?? ABSENT;
    expect(next.externalRef).toBe("ref-1");
    expect(fieldsOf(next)).toMatchObject({
      nextPollAt: ELEVEN,
      pollClaimedUntil: null,
      pollClaimToken: null,
      pollConsecutiveFailures: 2,
      lastPolledAt: TEN,
    });
    // the reference did not change: the record is not rewritten
    expect(writtenFieldsOf(claimed, next)).not.toHaveProperty("$set.record");
    expect(writtenFieldsOf(claimed, next)).not.toHaveProperty("$unset");
  });

  it("agbossjs/agboss#1569: the candidate ids a poll refused are written with the reschedule and read back", () => {
    const claimed = claimPollChange(sent(), TEN, { token: "tok", until: ELEVEN })?.pause ?? ABSENT;
    const next: PauseRecord = {
      ...(reschedulePollChange(claimed, "tok", { at: TEN, nextPollAt: ELEVEN, failures: 0 })
        ?.pause ?? ABSENT),
      refusedCandidateIds: ["answer-1", "answer-2"],
    };
    expect(writtenFieldsOf(claimed, next)).toHaveProperty("$set.refusedCandidateIds", [
      "answer-1",
      "answer-2",
    ]);
    expect(writtenFieldsOf(claimed, next)).not.toHaveProperty("$set.record");

    const base = documentOf(pauseOf("p"));
    expect(
      pauseOfDocument({ ...base, refusedCandidateIds: ["answer-1", "answer-2"] }),
    ).toHaveProperty("refusedCandidateIds", ["answer-1", "answer-2"]);
    expect(pauseOfDocument({ ...base, refusedCandidateIds: null })).not.toHaveProperty(
      "refusedCandidateIds",
    );
  });

  it("an answer found clears every poll field and closes the pause as DecidedOnPoll", () => {
    const claimed = claimPollChange(sent(), TEN, { token: "tok", until: ELEVEN })?.pause ?? ABSENT;
    const resolved = resolveOnPollChange(
      claimed,
      "tok",
      { decision: "approve", actor: undefined },
      TEN,
      { listeners: [] },
    );
    expect(resolved?.pause.status).toBe(PauseStatus.Resolved);
    expect(resolved?.pause.resolution).toBe(PauseResolution.DecidedOnPoll);
    expect(fieldsOf(resolved?.pause ?? ABSENT)).toMatchObject({
      nextPollAt: null,
      pollClaimedUntil: null,
      pollClaimToken: null,
      pollAttempts: null,
    });
  });

  it("a document's poll and hold fields are laid over its record when read; null and missing are none", () => {
    const base = documentOf(pauseOf("p"));
    const read = pauseOfDocument({
      ...base,
      nextPollAt: TEN,
      pollClaimedUntil: ELEVEN,
      pollClaimToken: "tok",
      pollAttempts: 3,
      pollConsecutiveFailures: 1,
      lastPolledAt: NINE,
      shiftedHoldEpoch: 2,
    });
    expect(read).toMatchObject({
      nextPollAt: TEN,
      pollClaimedUntil: ELEVEN,
      pollClaimToken: "tok",
      pollAttempts: 3,
      pollConsecutiveFailures: 1,
      lastPolledAt: NINE,
      shiftedHoldEpoch: 2,
    });
    const none = pauseOfDocument({ ...base, nextPollAt: null, pollClaimToken: null });
    expect(none).not.toHaveProperty("nextPollAt");
    expect(none).not.toHaveProperty("pollClaimToken");
    expect(pauseOfDocument(base)).not.toHaveProperty("shiftedHoldEpoch");
  });

  it("a hold's shift that moves the total wait rewrites the record; one that does not, writes fields only", () => {
    const before: PauseRecord = {
      ...pauseOf("p"),
      expiresAt: TEN,
      maxExpiresAt: ELEVEN,
    };
    const shifted =
      holdShiftChange(before, { delta: 60_000, heldAt: NINE, holdEpoch: 1 })?.pause ?? ABSENT;
    const written = writtenFieldsOf(before, shifted) as { $set: Record<string, unknown> };
    expect(written.$set.shiftedHoldEpoch).toBe(1);
    expect(written.$set.expiresAt).toEqual(new Date(TEN.getTime() + 60_000));
    expect(JSON.parse(written.$set.record as string)).toMatchObject({
      maxExpiresAt: new Date(ELEVEN.getTime() + 60_000).toISOString(),
    });
    expect(JSON.parse(written.$set.record as string)).not.toHaveProperty("shiftedHoldEpoch");
    const expired: PauseRecord = { ...pauseOf("p"), expiresAt: NINE };
    const markedOnly =
      holdShiftChange(expired, { delta: 1, heldAt: TEN, holdEpoch: 1 })?.pause ?? ABSENT;
    expect(writtenFieldsOf(expired, markedOnly)).not.toHaveProperty("$set.record");
  });
});

describe("the compare-and-set filters of the poll and the hold shift", () => {
  it("a claim needs a pending pause whose poll is a date at or before now, unclaimed or over, and open", () => {
    expect(pollDueAt(TEN)).toEqual({
      status: "pending",
      $and: [
        { nextPollAt: { $lte: TEN, $type: "date" } },
        { $or: [{ pollClaimedUntil: null }, { pollClaimedUntil: { $lte: TEN } }] },
        { $or: [{ expiresAt: null }, { expiresAt: { $gt: TEN } }] },
      ],
    });
  });

  it("only the claim's token reschedules, releases or resolves, and a resolve only while open", () => {
    expect(claimedBy("tok")).toEqual({ status: "pending", pollClaimToken: "tok" });
    expect(claimedAndOpenAt("tok", TEN)).toEqual({
      status: "pending",
      pollClaimToken: "tok",
      $or: [{ expiresAt: null }, { expiresAt: { $gt: TEN } }],
    });
  });

  it("a shift is admitted once per hold epoch", () => {
    expect(unshiftedFor(3)).toEqual({
      status: "pending",
      $or: [{ shiftedHoldEpoch: null }, { shiftedHoldEpoch: { $lt: 3 } }],
    });
  });
});

describe("the due scan", () => {
  /** A fake database that logs the one find it is asked. */
  function recording() {
    const log: unknown[] = [];
    const cursor = {
      sort: (sort: unknown) => {
        log.push(["sort", sort]);
        return cursor;
      },
      limit: (limit: unknown) => {
        log.push(["limit", limit]);
        return cursor;
      },
      toArray: () => Promise.resolve([]),
    };
    const db = {
      collection: (name: string) => ({
        find: (filter: unknown) => {
          log.push(["find", name, filter]);
          return cursor;
        },
      }),
    };
    return { db: db as never, log };
  }

  it("reads the due polls in the index's order, past the keyset, limited", async () => {
    const { db, log } = recording();
    await dueForPoll(db, TEN, 7, { at: NINE, tenantId: "t", pauseId: "p" });
    expect(log).toEqual([
      [
        "find",
        "agboss_pauses",
        {
          $and: [
            pollDueAt(TEN),
            {
              $or: [
                { nextPollAt: { $gt: NINE } },
                { nextPollAt: NINE, tenantId: { $gt: "t" } },
                { nextPollAt: NINE, tenantId: "t", pauseId: { $gt: "p" } },
              ],
            },
          ],
        },
      ],
      ["sort", { nextPollAt: 1, tenantId: 1, pauseId: 1 }],
      ["limit", 7],
    ]);
  });

  it("an Invalid Date for now is refused before any command", async () => {
    const { db, log } = recording();
    await expect(dueForPoll(db, new Date(Number.NaN), 1)).rejects.toThrow();
    expect(log).toEqual([]);
  });
});
