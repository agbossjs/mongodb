---
section: Fixed
issue: 1472
---

**The first real MongoDB run of the 0.1.2 stores** (agbossjs/agboss#1472, agbossjs/mongodb#55): `pauseOf` of the lease store gives the framework's hold beside the pause and the fence (it read the fence document and dropped the hold); the first start of a history record stays when a later save of the record names another; a stored fenced-effect result's business-key fingerprint is a payload, nulled by an erasure with the result; a snapshot is swept unless a build was registered strictly after the cutoff; the errors the framework itself raises inside a write's transaction (an erased tree, an erasure in progress) reach the caller as they are, never as `OutcomeUnknown`; the indexes of the erasure's selects (the tree fences, the fenced results, the threads, the thread owners, the execution ids, the snapshots, the A2A tasks and direct messages, the build stamps) are answered by an index, never a collection scan. The `agboss_tree_fences` indexes `by_owner` and `by_thread` are no longer partial: a partial index is not used for an owner asked as `[ann, null, ""]`.

The child queue's watch and the stores called from a step's body (the fenced effects, the outbound calls) take the connection itself, not the effect guard's proxy of it (#1459): behind the proxy the watch never opened and a fenced write was refused as an unprotected write in the step's body, which failed every fault scenario that charged.
