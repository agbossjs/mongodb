---
section: Added
issue: 1628
---

**`MongoExecutionStreamRepository`** (agbossjs/agboss#1628, #1613): the execution streams on MongoDB, in the new collections
`agboss_execution_stream_heads` and `agboss_execution_stream_events` (schema version 4, a `stop-required` step, as a 0.1.3 instance does not know them and its erasures would leave streams behind: new collections and
their indexes). `appendBatch` is one transaction — the erased check, the head's last sequence, the inserts, the ring buffer's trim
and the head — so two instances never get one sequence; `readAfter` reads the erased check, the head and the events in one;
`deleteExpired` removes only an ended tree's expired stream; `watchTree` is one change stream of the instance on the heads, shared
by its readers. An erasure deletes the documents. `MongoDriver` provides it. Run `agboss-mongodb migrate` before the first start of
0.1.4.
