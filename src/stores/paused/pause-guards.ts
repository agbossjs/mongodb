import { PauseStatus } from "@agboss/core";
import type { Filter } from "mongodb";
import type { PauseDocument } from "./pause-documents.js";

/**
 * The conditions of every pause transition's compare-and-set (#938, #910 I1–I3): the filter of the
 * one write that records the change, so a transition that does not hold writes nothing, and the
 * deadline is judged in that write — never from a read that another instance may have outdated.
 */

/** A pending pause that takes an answer at `at`: no deadline, or one after it (I1, I2). */
export const openAt = (at: Date): Filter<PauseDocument> => ({
  status: PauseStatus.Pending,
  $or: [{ expiresAt: null }, { expiresAt: { $gt: at } }],
});

/** A pending pause whose deadline is at or before `at`. */
export const dueAt = (at: Date): Filter<PauseDocument> => ({
  status: PauseStatus.Pending,
  expiresAt: { $lte: at },
});

/**
 * What a deadline change moves (#1099, #1148, #1307): a pending pause open at `at` (a write after
 * the deadline is refused, the store's filter deciding, never the caller's read) whose stored
 * deadline is still the one the caller read (`previous`; `undefined`: it had none — a missing field
 * or `null` matches) — never "later than": a deadline may move either way, and to or from none.
 */
export const changeableAt = (at: Date, previous: Date | undefined): Filter<PauseDocument> =>
  previous === undefined
    ? { status: PauseStatus.Pending, expiresAt: null }
    : {
        status: PauseStatus.Pending,
        $and: [{ expiresAt: { $eq: previous } }, { expiresAt: { $gt: at } }],
      };

/** A pending pause whose reminder is due and whose deadline is after `at`: the reminder, once. */
export const remindableAt = (at: Date): Filter<PauseDocument> => ({
  status: PauseStatus.Pending,
  expiresAt: { $gt: at },
  remindAt: { $lte: at },
});

/** A pause that is still `status`: a cancel, or the closing of an answer no step took. */
export const inStatus = (status: PauseStatus): Filter<PauseDocument> => ({ status });

/**
 * A pending pause whose poll is due at `at` and unclaimed (or its claim over), open at `at`
 * (agbossjs/agboss#1492): the filter of `claimPoll`'s one write, so of two looks that read it as due
 * exactly one claims it. `null` is no date: a pause with no scheduled poll never matches.
 */
export const pollDueAt = (at: Date): Filter<PauseDocument> => ({
  status: PauseStatus.Pending,
  $and: [
    { nextPollAt: { $lte: at, $type: "date" } },
    { $or: [{ pollClaimedUntil: null }, { pollClaimedUntil: { $lte: at } }] },
    { $or: [{ expiresAt: null }, { expiresAt: { $gt: at } }] },
  ],
});

/** A pending pause whose poll claim is `token`'s: only its holder reschedules, releases or resolves. */
export const claimedBy = (token: string): Filter<PauseDocument> => ({
  status: PauseStatus.Pending,
  pollClaimToken: token,
});

/** A pending pause claimed by `token` and open at `at`: the answer a poll found is written only before the deadline. */
export const claimedAndOpenAt = (token: string, at: Date): Filter<PauseDocument> => ({
  status: PauseStatus.Pending,
  pollClaimToken: token,
  $or: [{ expiresAt: null }, { expiresAt: { $gt: at } }],
});

/** A pending pause not yet shifted for the hold epoch `epoch` or a later one (#1458): a lift shifts each once. */
export const unshiftedFor = (epoch: number): Filter<PauseDocument> => ({
  status: PauseStatus.Pending,
  $or: [{ shiftedHoldEpoch: null }, { shiftedHoldEpoch: { $lt: epoch } }],
});

/** The conditions as a store holds them: one place a broken store (a test's) replaces. */
export interface PauseGuards {
  open(at: Date): Filter<PauseDocument>;
  due(at: Date): Filter<PauseDocument>;
  changeable(at: Date, previous: Date | undefined): Filter<PauseDocument>;
  remindable(at: Date): Filter<PauseDocument>;
  inStatus(status: PauseStatus): Filter<PauseDocument>;
  pollDue(at: Date): Filter<PauseDocument>;
  claimedBy(token: string): Filter<PauseDocument>;
  claimedAndOpen(token: string, at: Date): Filter<PauseDocument>;
  unshiftedFor(epoch: number): Filter<PauseDocument>;
}

export const PAUSE_GUARDS: PauseGuards = {
  open: openAt,
  due: dueAt,
  changeable: changeableAt,
  remindable: remindableAt,
  inStatus,
  pollDue: pollDueAt,
  claimedBy,
  claimedAndOpen: claimedAndOpenAt,
  unshiftedFor,
};
