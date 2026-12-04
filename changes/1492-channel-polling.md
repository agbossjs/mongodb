---
section: Added
issue: 1492
---

**Channel polling and the hold deadline shift on the pause store** (agbossjs/agboss#1492, #1458): the poll fields of a pause are fields of its document (`nextPollAt`, `pollClaimedUntil`, `pollClaimToken`, `pollAttempts`, `pollConsecutiveFailures`, `lastPolledAt`; `null` when none) with the partial index `by_next_poll`; `markSentByTenantIdAndPauseId` takes `nextPollAt`; `findDuePolls`, `claimPoll`, `reschedulePoll`, `releasePoll` and `resolveOnPollByTenantIdAndPauseId` (`PauseResolution.DecidedOnPoll`) are compare-and-sets by the claim's token, and `shiftForHoldByTenantIdAndPauseId` moves a pause's deadlines once per hold epoch.
