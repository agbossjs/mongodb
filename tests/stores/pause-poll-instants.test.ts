/**
 * agbossjs/agboss#1492: a poll's times that are an Invalid Date are refused by the name of the field before anything is
 * read or written — the claim's end, the next poll, the scan's cut-off.
 */
import { StoreError } from "@agboss/core/stores";
import { VirtualClock } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { MongoPausedExecutionRepository } from "../../src/index.js";
import { dueForPoll } from "../../src/stores/paused/pause-poll-scans.js";
import { recordingDb } from "../support/recording-db.js";

const BAD = new Date(Number.NaN);
const NOW = new Date("2026-01-05T10:00:00.000Z");

const refusing = (field: string): Error =>
  new StoreError.UnreadableRecord({ record: "pause", fields: field, isInvalidDate: true });

/** What `call` throws or rejects with. */
async function refusalOf(call: () => Promise<unknown>): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("a poll with an Invalid Date", () => {
  const world = recordingDb();
  const store = new MongoPausedExecutionRepository(world.connection as never, new VirtualClock());

  it("is refused by the field's name, nothing read or written", async () => {
    const claim = await refusalOf(() => Promise.resolve(store.claimPoll("t", "p", NOW, BAD, "k")));
    const schedule = await refusalOf(() =>
      store.reschedulePoll("t", "p", "k", { at: NOW, nextPollAt: BAD, failures: 0 }),
    );
    const scan = await refusalOf(() => dueForPoll(world.db as never, BAD, 10));

    expect(claim).toEqual(refusing("claimUntil"));
    expect(schedule).toEqual(refusing("nextPollAt"));
    expect(scan).toEqual(refusing("at"));
    expect(world.calls).toEqual([]);
  });
});
