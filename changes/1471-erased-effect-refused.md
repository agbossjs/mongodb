---
section: Fixed
issue: 1471
---

**An erased effect or outbound call is refused with `EffectErasedError`** (agbossjs/agboss#1471), as in the other stores: a replay of one ended in an error about an unreadable document. Nothing was run or sent again, before or now. The listings of calls by status and by root leave erased calls out: one erased call made the whole page unreadable. `deleteExpired` of the effects counts the results and the marks it removed, as its contract says, no longer the lock documents.
