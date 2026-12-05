---
section: Added
issue: 1471
---

**Actor anonymisation** (agbossjs/agboss#1471, decision 118): `MongoPausedExecutionRepository`, `MongoExecutionHistoryRepository` and `MongoExecutionRecordRepository` implement `anonymiseActor` over the six actor-bearing collections (`agboss_pauses`, `agboss_pause_notices`, `agboss_paused_executions`, `agboss_pause_answers`, `agboss_thread_status_transitions`, `agboss_execution_history`), found by the multikey `actorIds` index (`by_actor`, `{ tenantId, actorIds }`) and rewritten with the core's walkers, one document per transaction; the rewrite is recorded first in `agboss_actor_rewrites`. The same stores bind the key (`bindActorKeyring`) and refuse to write an anonymised actor back: the rewrites of the tenant are read in the write's own transaction and the core's `ActorGuard` maps the value (`ActorKeyMissingError` / `ActorKeyMismatchError` fail closed). `openPausesOf` answers the pauses an actor is assigned to. A paused run's document now carries its `tenantId` and `threadId`. An owner's erasure selects documents of the owner's threads (those its thread documents and its claims' fences name) that carry no owner too, and never another owner's.
