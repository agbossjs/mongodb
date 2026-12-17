---
section: Added
issue: 1529
---

**An operator's pending directive on the tree's fence document, and the directives of an execution's history**
(agbossjs/agboss#1529, repin onto `@agboss/core` 0.1.3): `recordSteer` / `pendingSteerOf` / `claimSteer` /
`clearSteer` keep one directive per tree in `agboss_tree_fences.pendingSteer` — refused, nothing written, for an
erased, erasure-blocked, cancelled, stopped or held tree in one transaction with the steer's status-history
document (trigger `steer`); the steer's owner and thread are kept where the document has none; a claim and a clear
are one conditional command each; `markErased` and an erasure's data map clear it. `ExecutionHistoryRepository.recordSteer`
merges by `steerId` into the document's `steers` (beside the record's text, its actors in `actorIds`), kept by a save
and by a payload compaction. A record's `treeSummary` (agbossjs/agboss#1550) is kept verbatim.
