---
section: Breaking
issue: 1336
---

**A tree's marks moved off the lease document** (agbossjs/agboss#1336, ADR-0037): the cancel request, the stop, the external pause with its fence and the framework's hold are fields of the tree's own `agboss_tree_fences` document, which no lease operation writes — a root's renewal never meets the fenced writes of its children, which write the fence document to lock the marks they read. A mark made before the tree's first `acquire` makes no lease document: the first acquire is token 1. A reclaim under an `Immediate` pause carries the fence to the new token in one transaction. No data of 0.1.1 is migrated (clean `baseline_0_1_2`).
