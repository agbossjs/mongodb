/**
 * agbossjs/agboss#1492 and #1458 on a real MongoDB (pending until the Docker stage): the channel's
 * poll is claimed by exactly one of several instances, only the claim's token reschedules, releases
 * or resolves, an answer found is `DecidedOnPoll` with its closed notice and cleared poll fields, an
 * expiry owns the pause from its deadline, the due scan reads the partial index, and a lift's shift
 * moves each pause once per hold epoch.
 */
import { PauseResolution, PauseStatus } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { Collections, MongoPausedExecutionRepository } from "../../src/index.js";
import { emptyAll, testDatabase } from "../support/database.js";
import { pauseOf } from "../support/pauses.js";
import { connectionTo } from "../support/stores.js";

const database = testDatabase();
beforeEach(() => emptyAll(database.url()));

const NINE = new Date("2026-01-05T09:00:00.000Z");
const TEN = new Date("2026-01-05T10:00:00.000Z");
const ELEVEN = new Date("2026-01-05T11:00:00.000Z");
const NOBODY = { listeners: [] };

const storeOn = (clock = new VirtualClock()) =>
  new MongoPausedExecutionRepository(connectionTo(database.url()), clock);

/** A sent pause whose first poll is due at ten, with a deadline at eleven. */
async function scheduled(store: MongoPausedExecutionRepository, id = "p") {
  await store.findOrCreateByStepKey({ ...pauseOf(id), expiresAt: ELEVEN });
  await store.markSentByTenantIdAndPauseId("default", id, NOBODY, "ref-1", TEN);
}

describe("channel polling", () => {
  it("a send schedules the first poll; the due scan finds it only from then", async () => {
    const store = storeOn();
    await scheduled(store);
    expect(await store.findDuePolls(NINE, 10)).toEqual([]);
    const due = await store.findDuePolls(TEN, 10);
    expect(due.map((pause) => pause.pauseId)).toEqual(["p"]);
    expect(due[0]?.nextPollAt).toEqual(TEN);
  });

  it("of several instances claiming at once exactly one wins, and the claim hides the poll", async () => {
    const stores = Array.from({ length: 4 }, () => storeOn());
    await scheduled(stores[0] as MongoPausedExecutionRepository);
    const until = new Date(TEN.getTime() + 30_000);
    const claims = await Promise.all(
      stores.map((store, index) =>
        store.claimPoll("default", "p", TEN, until, `token-${String(index)}`),
      ),
    );
    expect(claims.filter((claim) => claim !== undefined)).toHaveLength(1);
    expect(await stores[0]?.findDuePolls(TEN, 10)).toEqual([]);
    // once the claim is over the poll is due again
    expect((await stores[0]?.findDuePolls(new Date(until.getTime()), 10))?.length).toBe(1);
  });

  it("only the token's holder reschedules, releases or resolves; a stale holder changes nothing", async () => {
    const store = storeOn();
    await scheduled(store);
    const until = new Date(TEN.getTime() + 30_000);
    await store.claimPoll("default", "p", TEN, until, "mine");
    expect(
      await store.reschedulePoll("default", "p", "stale", {
        at: TEN,
        nextPollAt: ELEVEN,
        failures: 0,
      }),
    ).toBe(false);
    expect(await store.releasePoll("default", "p", "stale")).toBe(false);
    expect(
      await store.resolveOnPollByTenantIdAndPauseId(
        "default",
        "p",
        { decision: "approve", actor: undefined },
        TEN,
        NOBODY,
        "stale",
      ),
    ).toBeUndefined();

    expect(
      await store.reschedulePoll("default", "p", "mine", {
        at: TEN,
        nextPollAt: new Date(TEN.getTime() + 60_000),
        failures: 1,
      }),
    ).toBe(true);
    const after = await store.findByTenantIdAndPauseId("default", "p");
    expect(after).toMatchObject({
      pollConsecutiveFailures: 1,
      lastPolledAt: TEN,
      externalRef: "ref-1",
    });
    expect(after?.pollClaimToken).toBeUndefined();
  });

  it("an answer found closes the pause as DecidedOnPoll, clears the poll and writes the closed notice", async () => {
    const store = storeOn();
    await scheduled(store);
    await store.claimPoll("default", "p", TEN, new Date(TEN.getTime() + 30_000), "mine");
    const resolved = await store.resolveOnPollByTenantIdAndPauseId(
      "default",
      "p",
      { decision: "approve", actor: undefined },
      TEN,
      { listeners: ["audit"] },
      "mine",
    );
    expect(resolved).toMatchObject({
      status: PauseStatus.Resolved,
      resolution: PauseResolution.DecidedOnPoll,
    });
    const found = await store.findByTenantIdAndPauseId("default", "p");
    expect(found?.nextPollAt).toBeUndefined();
    expect(found?.pollClaimToken).toBeUndefined();
    expect(await database_notices("closed")).toBeGreaterThan(0);
    expect(await store.findDuePolls(ELEVEN, 10)).toEqual([]);
  });

  it("an answer found at or after the deadline is refused: the expiry owns the pause", async () => {
    const store = storeOn();
    await scheduled(store);
    await store.claimPoll("default", "p", TEN, new Date(TEN.getTime() + 30_000), "mine");
    expect(
      await store.resolveOnPollByTenantIdAndPauseId(
        "default",
        "p",
        { decision: "approve", actor: undefined },
        ELEVEN,
        NOBODY,
        "mine",
      ),
    ).toBeUndefined();
  });
});

describe("a lift's shift of deadlines", () => {
  it("moves a pending pause once per hold epoch, never twice, and never revives an expired one", async () => {
    const store = storeOn();
    await store.findOrCreateByStepKey({ ...pauseOf("a"), expiresAt: ELEVEN });
    await store.findOrCreateByStepKey({ ...pauseOf("gone", "run-1:gone:1"), expiresAt: NINE });
    const shift = { delta: 60_000, heldAt: TEN, holdEpoch: 1 };
    const shifted = await store.shiftForHoldByTenantIdAndPauseId("default", "a", shift);
    expect(shifted?.expiresAt).toEqual(new Date(ELEVEN.getTime() + 60_000));
    expect(await store.shiftForHoldByTenantIdAndPauseId("default", "a", shift)).toBeUndefined();
    const marked = await store.shiftForHoldByTenantIdAndPauseId("default", "gone", shift);
    expect(marked?.expiresAt).toEqual(NINE);
    expect(marked?.shiftedHoldEpoch).toBe(1);
    // a later epoch shifts again
    expect(
      (await store.shiftForHoldByTenantIdAndPauseId("default", "a", { ...shift, holdEpoch: 2 }))
        ?.expiresAt,
    ).toEqual(new Date(ELEVEN.getTime() + 120_000));
  });
});

/** How many mailbox notices of `kind` exist. */
async function database_notices(kind: string): Promise<number> {
  const boxes = await connectionTo(database.url())
    .db.collection(Collections.PauseNotices)
    .find({})
    .toArray();
  return boxes.flatMap((box) =>
    (box["notices"] as { kind: string }[]).filter((n) => n.kind === kind),
  ).length;
}
