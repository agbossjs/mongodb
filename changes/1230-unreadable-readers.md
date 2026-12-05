---
section: Fixed
issue: 1230
---

**A stored value of the wrong type or too deep is `StoreError.UnreadableRecord`** (agbossjs/agboss#1230): the readers of the pause record and closing, the paused run, the history record, the fenced result, the mesh request, the audit event, the A2A task, message and direct message, and the execution tree value read their documents with the core's `readStoredValue` / `parsedStoredJson` — a BSON Binary, number or object where a text belongs, JSON that is not an object, and a text nested deeper than `MAX_STORED_JSON_DEPTH` fail with the coded error naming the record and its ids, never a raw `ZodError`, `TypeError` or `RangeError`, and never a value. The actor stores' own parses of stored JSON read the same way.
