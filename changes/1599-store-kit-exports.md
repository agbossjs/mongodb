---
section: Changed
issue: 1599
---

**The store kit's names come from `@agboss/core/stores`** (agbossjs/agboss#1599): the checkpoint saver reads LangGraph's
special write indexes from the core's `WRITES_IDX_MAP` and declares itself a `LatestByStepCheckpointSaver`, and a mark on
an erased tree throws the core's `erasedWriteOf` — the copies this package restated are gone. No behaviour change, no
migration.
