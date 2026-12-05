---
section: Added
issue: 1471
---

**Erasure guards and children** (agbossjs/agboss#1471, D25, D139): a pause open (`findOrCreateByStepKey`) and a checkpoint `put` / `putWrites` refuse an erased tree inside their own transaction; a stored fenced-effect result carries its tenant, tree, owner and thread, an outbound call its owner and thread, so an owner's or a thread's erasure reaches them; the notices of a pause and the messages of an A2A task are deleted with their parents by `(tenantId, pauseId)` / `(tenantId, taskId)` in one transaction per batch, children first; the idle-thread sweep pages by the keyset `(lastActiveAt, tenantId, threadId)` from where its last look stopped. `MongoCheckpointSaver implements LatestByStepCheckpointSaver` on the core's `stepOf` (agbossjs/mongodb#53).
