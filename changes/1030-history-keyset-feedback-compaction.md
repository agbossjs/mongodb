---
section: Added
issue: 1030
---

**The history's `query` is a keyset on the server** (agbossjs/agboss#1030, #865): `(startedMs, tenantId, executionId)` ascending, byte-ordered, no `skip()` and no sort in memory, with the filters tenant, period, workflow, route signature, status, feedback and anomaly, each on its own compound index. `appendFeedback` and `markAnomaly` are one conditional update each, `save` keeps the document's own feedback, anomalies and first start, so an entry is never lost to the save that ends an execution or to `compactPayloadsBefore` (a compare-and-set on the document's revision), in either order. `ExecutionHistoryStatus.Running` header rows can be removed with `deleteRunning`. The paging by position (`listing-window`) is gone.
