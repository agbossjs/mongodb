---
section: Added
issue: 1552
---

**A cancel bound to a hold's epoch** (agbossjs/agboss#1552): `requestCancel(tree, transition, { expectedHoldEpoch })`
answers a `boolean`; bound, its one conditional command matches only a tree held at exactly that epoch with no lift
latched (`holdReason` set, `liftAt` null, `holdEpoch` equal) and upserts nothing — `false`, with no mark and no history
document, for a tree lifted, cleared, held again or never held.
