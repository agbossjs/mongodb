---
section: Fixed
issue: 1471
---

**An erased effect or outbound call is refused with `EffectErasedError`** (agbossjs/agboss#1471), as in the other stores: a replay of one ended in an error about an unreadable document. Nothing was run or sent again, before or now. The listings of calls by status and by root leave erased calls out: one erased call made the whole page unreadable. (The other stores keep an erased call's row in both listings, its texts cleared; here nothing but the key and the state is left of it.) `deleteExpired` of the effects counts the results and the marks it removed, as its contract says, no longer the lock documents.
