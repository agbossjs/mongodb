---
section: Added
issue: 1628
---

**`MongoRootExecutionQueueRepository`** (agbossjs/agboss#1628, #1614, ADR-0045): the durable queue of roots `app.enqueue` accepts,
in the new collection `agboss_root_execution_queue` (schema version 3, a `stop-required` step: a new collection and its indexes; a 0.1.3 instance does not know it, so its erasures and its snapshot sweep would not be correct beside it: stop the 0.1.3 instances, migrate, start 0.1.4). A
save is one transaction (the erased check, the replay and business-key checks, the insert; a business key is unique per tenant by a
partial unique index); a claim is one `findOneAndUpdate` of the longest-waiting row the build may start, or — when the worker reads
only some payload codecs — the first row no unread head of its thread holds back; completions, requeues and withdrawals are filtered
on the claim's status; `watchQueued` is a change stream on the collection. An erasure deletes a root with no business key and
tombstones a keyed one. The snapshot sweep keeps the snapshot a queued or running root names. `MongoDriver` provides it. Run `agboss-mongodb migrate` before the first start of 0.1.4.
