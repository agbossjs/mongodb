---
section: Added
issue: 1471
---

**Erasure, the lease store's part and the data maps** (agbossjs/agboss#1469, #1470, #1471): every store class declares a `static dataMap` over its own collections and an `eraseData` that executes it by the keys it declares (a tenant, an owner, a thread, reached through the fence documents' roots and the tree's execution ids); the lease store keeps durable erasure jobs and blocks (`agboss_erasure_jobs`, `agboss_erasure_blocks`), claims an execution id once with its owner and thread and refuses it for a blocked scope or an erased tree, sets the irreversible `erasedAt` of a tree's fence document, and holds the anonymised actors' rewrites (`agboss_actor_rewrites`). A fenced write, a history save, a tree key and a queued child refuse an erased tree inside their own transaction. Not yet written: the actors' anonymisation of the stores' documents and the pause and checkpoint guards.
