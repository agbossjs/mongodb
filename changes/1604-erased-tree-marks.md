---
section: Fixed
issue: 1604
---

**An erased tree takes no mark, and `markErased` clears the framework's hold** (agbossjs/agboss#1604): `requestPause`,
`requestCancel`, `requestStop`, `unpause`, `raiseFrameworkHold`, `latchHoldLift`, `clearFrameworkHold` and `clearSteer`
of a tree whose fence document has `erasedAt` refuse with `ExecutionError.Erased` (naming the tree and the writer, never
a value) and write nothing — no mark, no free-text reason, no status-history document. A mark's single command carries
`erasedAt: null` in its filter, and an unmatched upsert or update is told apart by reading the document (erased: the
refusal; a concurrent first write: the mark runs once more); a mark with its history document reads the refusal first in
its transaction, which a `markErased` landing meanwhile conflicts with. `markErased` unsets `holdReason`, `holdBuild`,
`heldAt` and `liftAt` with the pause reason and the pending directive (`holdEpoch` and the fence stay), on every call.
