import type { PauseRecord } from "@agboss/core";
import { withoutPoll } from "@agboss/core/stores";
import { z } from "zod";

/**
 * The poll and hold fields of a pause's document (agbossjs/agboss#1492, #1458): fields of their own beside the
 * record, so the due scan's partial index reads them and a claim is one conditional write; `null` when the pause
 * has none (never missing, and `null` is no date, so the index holds only a scheduled poll).
 */

export interface PollDocumentFields {
  nextPollAt: Date | null;
  pollClaimedUntil: Date | null;
  pollClaimToken: string | null;
  pollAttempts: number | null;
  pollConsecutiveFailures: number | null;
  lastPolledAt: Date | null;
  /** The candidate ids earlier polls refused, oldest first (agbossjs/agboss#1569); a document written before them has none. */
  refusedCandidateIds: string[] | null;
  /** The hold epoch the pause was last shifted for at a lift (#1458); `null`: never. */
  shiftedHoldEpoch: number | null;
}

/** The poll fields as a document stores them, validated on the way out. */
export const PollStored = z.object({
  nextPollAt: z.date().nullable().optional(),
  pollClaimedUntil: z.date().nullable().optional(),
  pollClaimToken: z.string().nullable().optional(),
  pollAttempts: z.number().int().nullable().optional(),
  pollConsecutiveFailures: z.number().int().nullable().optional(),
  lastPolledAt: z.date().nullable().optional(),
  refusedCandidateIds: z.array(z.string()).nullable().optional(),
  shiftedHoldEpoch: z.number().int().nullable().optional(),
});

/** The fields a change of a pause writes: what the pause has now, `null` for what it has not. */
export const pollFieldsOf = (pause: PauseRecord): PollDocumentFields => ({
  nextPollAt: pause.nextPollAt ?? null,
  pollClaimedUntil: pause.pollClaimedUntil ?? null,
  pollClaimToken: pause.pollClaimToken ?? null,
  pollAttempts: pause.pollAttempts ?? null,
  pollConsecutiveFailures: pause.pollConsecutiveFailures ?? null,
  lastPolledAt: pause.lastPolledAt ?? null,
  refusedCandidateIds:
    pause.refusedCandidateIds === undefined ? null : [...pause.refusedCandidateIds],
  shiftedHoldEpoch: pause.shiftedHoldEpoch ?? null,
});

const iso = (date: Date | null | undefined): string | null | undefined =>
  date instanceof Date ? date.toISOString() : date;

/** The fields a document keeps, laid over its record when read (`null`, or none: the pause has none). */
export function pollOverlayOf(
  stored: z.infer<typeof PollStored>,
): readonly (readonly [string, unknown])[] {
  return [
    ["nextPollAt", iso(stored.nextPollAt)],
    ["pollClaimedUntil", iso(stored.pollClaimedUntil)],
    ["pollClaimToken", stored.pollClaimToken],
    ["pollAttempts", stored.pollAttempts],
    ["pollConsecutiveFailures", stored.pollConsecutiveFailures],
    ["lastPolledAt", iso(stored.lastPolledAt)],
    ["refusedCandidateIds", stored.refusedCandidateIds],
    ["shiftedHoldEpoch", stored.shiftedHoldEpoch],
  ];
}

/**
 * The text of a pause's `record`: the pause without its poll state, which lives in the document's own fields and is
 * laid over the record when read — one source of each field, never a stale copy in the text.
 */
export const recordTextOf = (pause: PauseRecord): string => {
  const rest = { ...withoutPoll(pause) };
  Reflect.deleteProperty(rest, "shiftedHoldEpoch");
  return JSON.stringify(rest);
};
