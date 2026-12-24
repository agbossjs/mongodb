---
section: Added
issue: 1628
---

**`inspectSchema` and the safety of each schema step** (agbossjs/agboss#1628, #1617, #1624): `MongoDriver` reads the database's
schema without changing it — the version, the baseline, the steps applied and pending with their `MigrationSafety` and
`minReaderVersion`, the live execution leases and the live instances, and a rollout state (`current`, `uninitialized`,
`online-safe`, `stop-required`, `too-new`, `incompatible`, `incomplete`) — for `agboss db status`, `agboss db check` and the gate of
`agboss db migrate --online-only` / `--dry-run`. The baseline is `stop-required`, the `pauses_by_pause_id` index build `online-safe`.
`migrate` and a start with `MigrateOnStart` look at the live leases only when a pending step is not online-safe: an
online-safe one is applied beside the running instances. No migration.
