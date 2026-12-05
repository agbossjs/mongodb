---
section: Fixed
issue: 1254
---

**The queue watch's close** (agbossjs/agboss#1254, #1348, #1349): a loss of the stream a reopen adopted, during its reap, started a second reopen whose promise the first one's end cleared — `close()` now clears the field only if it is still its own and waits for every reopen; a second `close()` returns the first one's promise, so every `close()` resolves only after the stream's cursors are killed; a driver internal reshaped into a throwing getter is the internal missing, thrown as `MongoDriverInternalsError` with none of the driver's text.
