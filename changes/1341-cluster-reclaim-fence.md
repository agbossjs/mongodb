---
section: Fixed
issue: 1341
---

**A cluster lease taken back under an `Immediate` pause inherits the pause's fence** (agbossjs/agboss#1341): with a cluster lease store over MongoDB, `syncClusterLease` did not look whether the take is its holder's own reclaim, so a run that took its lease back while the tree was paused at once, or held by the framework, could go on writing. The lease and the fence are now written in one transaction, as in `reclaim`.
