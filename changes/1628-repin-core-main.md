---
section: Added
issue: 1628
---

**The 0.1.4 record-store contract** (agbossjs/agboss#1628, #1614, #1661): `appendIfRunAbsent` writes a run's record once
however many ingresses and workers race (the thread's document is written first, so the second append conflicts, runs again and
finds the record — no unique index over old data, nothing to stop); `pruneThreadTurns` removes the ended records of an active
thread beyond the newest ones kept, with the pause answers of their runs and the status history from before the oldest record kept;
`forgetExecutionBuilds` removes the build identity of ended trees; an `Api` instance's beat (`isWorker: false`) keeps its snapshot
alive and is no live worker of `liveBuilds`. The development pin is the core's main. No migration. The audit log reads the `traceparent` the core writes on a takeover and a
hand-over (#1611; 0.1.3 refused such a row), and a poll's `refusedCandidateIds` (#1569) are kept in the pause's document.
