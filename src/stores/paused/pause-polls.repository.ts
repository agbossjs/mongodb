import type { PauseActor, PauseRecord } from "@agboss/core";
import {
  assertValidInstant,
  claimPollChange,
  holdShiftChange,
  releasePollChange,
  reschedulePollChange,
  resolveOnPollChange,
  type HoldShift,
  type PauseAnswer,
  type PauseRecipients,
  type PollSchedule,
} from "@agboss/core/stores";
import { MongoPauseTransitions } from "./pause-transitions.repository.js";

/**
 * The channel's polls and the hold's deadline shift on the pause store (agbossjs/agboss#1492, #1458): each one
 * compare-and-set of `MongoPauseBase.change`, its filter the condition (`pause-guards.ts`), so of two instances
 * exactly one records it. The base of `MongoPausedExecutionRepository`.
 */
export abstract class MongoPausePolls extends MongoPauseTransitions {
  /**
   * `claimPoll` (agbossjs/agboss#1492): a due poll is claimed — its claim, token and attempt written —
   * by one compare-and-set whose filter is the due condition (`guards.pollDue`) at `now`, so of two looks
   * that read the pause as due exactly one claims it; `undefined` for the other, and for a pause that is
   * not due, closed, past its deadline or unknown.
   */
  claimPoll(
    tenantId: string,
    pauseId: string,
    now: Date,
    claimUntil: Date,
    claimToken: string,
  ): Promise<PauseRecord | undefined> {
    assertValidInstant(claimUntil, "claimUntil");
    return this.change(tenantId, pauseId, now, this.guards.pollDue(now), (before) =>
      claimPollChange(before, now, { token: claimToken, until: claimUntil }),
    );
  }

  /** `reschedulePoll`: the next poll scheduled and the claim given back, only by the claim's token (the compare-and-set's filter). */
  async reschedulePoll(
    tenantId: string,
    pauseId: string,
    claimToken: string,
    schedule: PollSchedule,
  ): Promise<boolean> {
    assertValidInstant(schedule.nextPollAt, "nextPollAt");
    const written = await this.change(
      tenantId,
      pauseId,
      schedule.at,
      this.guards.claimedBy(claimToken),
      (before) => reschedulePollChange(before, claimToken, schedule),
    );
    return written !== undefined;
  }

  /** `releasePoll`: the claim given back with nothing else changed, only by the claim's token. */
  async releasePoll(tenantId: string, pauseId: string, claimToken: string): Promise<boolean> {
    const released = await this.change(
      tenantId,
      pauseId,
      this.clock.now(),
      this.guards.claimedBy(claimToken),
      (before) => releasePollChange(before, claimToken),
    );
    return released !== undefined;
  }

  /**
   * The answer a poll found: `Pending → Resolved` as `DecidedOnPoll` with its closed notice, in one
   * transaction, only by the claim's token and only while the pause is open at `at` (the filter).
   */
  resolveOnPollByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    answer: PauseAnswer,
    at: Date,
    recipients: PauseRecipients,
    claimToken: string,
    actor?: PauseActor,
  ): Promise<PauseRecord | undefined> {
    // the person the channel's system verified (agbossjs/agboss#1520) is the answer's actor, guarded and indexed as
    // every actor of a pause is, in the change's own transaction
    return this.change(
      tenantId,
      pauseId,
      at,
      this.guards.claimedAndOpen(claimToken, at),
      (before) => resolveOnPollChange(before, claimToken, answer, at, recipients, actor),
    );
  }

  /**
   * A lift's shift of one pause (#1458): deadline, reminder and total wait moved later by the time held,
   * once per hold epoch — the filter admits a pending pause not yet shifted for `shift.holdEpoch` or a
   * later one, so a lift retried after a crash shifts each pause once, never twice.
   */
  shiftForHoldByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    shift: HoldShift,
  ): Promise<PauseRecord | undefined> {
    return this.change(
      tenantId,
      pauseId,
      this.clock.now(),
      this.guards.unshiftedFor(shift.holdEpoch),
      (before) => holdShiftChange(before, shift),
    );
  }
}
