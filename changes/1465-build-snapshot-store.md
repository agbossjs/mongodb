---
section: Added
issue: 1465
---

**Resume across a deployment** (agbossjs/agboss#1465): the build and snapshot store behind `ExecutionRecordRepository.builds` (`agboss_snapshots`, `agboss_builds` with a rank drawn once per build under a unique index, `agboss_build_instances`, `agboss_execution_builds`), the child queue keeps the build of a queued child and claims by eligibility in one atomic command. Removed: turn scoring (`agboss_execution_scores`) and config versions (`agboss_config_versions`, `rememberConfig`, `configSnapshots`); the scoring methods refuse until the core drops them (agbossjs/agboss#863).
