---
section: Changed
issue: 1553
---

**The checkpoint saver builds on `@agboss/core/stores`** (agbossjs/agboss#1553): `MongoCheckpointSaver` extends the
core's re-exported `BaseCheckpointSaver` (one class with the runtime's) and the package names no `@langchain/*`
package: the peer dependencies `@langchain/core` and `@langchain/langgraph-checkpoint` are gone. The peer
`@agboss/core` is `^0.1.3`.
