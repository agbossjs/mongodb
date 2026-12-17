---
section: Added
issue: 1520
---

**The person a channel's poll verified, and a listing by pause id** (agbossjs/agboss#1520):
`resolveOnPollByTenantIdAndPauseId(…, claimToken, actor?)` keeps that actor as the answer's, guarded and indexed as
every pause actor is; `PauseFilter.pauseId` selects one pause id, across tenants or within one, on the new index
`by_pause_id` of `agboss_pauses` — schema version 2 (`pauses_by_pause_id`): run `agboss-mongodb migrate` before
starting 0.1.3 instances. **Fixed:** a pause transition and a reassignment now return the pause as written — an actor
the write guard replaced by its pseudonym was handed back raw to the caller — and a reassignment in place guards the
assignees it writes and names them in `actorIds`.
