# Changelog

All notable changes to `@agboss/mongodb`, one section per release, in the
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) form. The package is versioned with
`@agboss/core` and released right after it, as one train (agbossjs/agboss `RELEASE_CHECKLIST.md`):
`@agboss/mongodb@X.Y.Z` declares the peer dependency `@agboss/core` `^X.Y.Z` and is built and
tested against the `@agboss/core@X.Y.Z` on npm. Before 1.0 a minor release may break the API; the
exact public surface is `api/mongodb.api.md`. Issue numbers are agbossjs/agboss's, pull requests
this repository's.

## [0.1.3] — 2026-12-17

### Changed

- **The checkpoint saver builds on `@agboss/core/stores`** (agbossjs/agboss#1553): `MongoCheckpointSaver` extends the
  core's re-exported `BaseCheckpointSaver` (one class with the runtime's) and the package names no `@langchain/*`
  package: the peer dependencies `@langchain/core` and `@langchain/langgraph-checkpoint` are gone. The peer
  `@agboss/core` is `^0.1.3`.
- **The store kit's names come from `@agboss/core/stores`** (agbossjs/agboss#1599): the checkpoint saver reads LangGraph's
  special write indexes from the core's `WRITES_IDX_MAP` and declares itself a `LatestByStepCheckpointSaver`, and a mark on
  an erased tree throws the core's `erasedWriteOf` — the copies this package restated are gone. No behaviour change, no
  migration.

### Added

- **The person a channel's poll verified, and a listing by pause id** (agbossjs/agboss#1520):
  `resolveOnPollByTenantIdAndPauseId(…, claimToken, actor?)` keeps that actor as the answer's, guarded and indexed as
  every pause actor is; `PauseFilter.pauseId` selects one pause id, across tenants or within one, on the new index
  `by_pause_id` of `agboss_pauses` — schema version 2 (`pauses_by_pause_id`): run `agboss-mongodb migrate` before
  starting 0.1.3 instances. **Fixed:** a pause transition and a reassignment now return the pause as written — an actor
  the write guard replaced by its pseudonym was handed back raw to the caller — and a reassignment in place guards the
  assignees it writes and names them in `actorIds`.
- **An operator's pending directive on the tree's fence document, and the directives of an execution's history**
  (agbossjs/agboss#1529, repin onto `@agboss/core` 0.1.3): `recordSteer` / `pendingSteerOf` / `claimSteer` /
  `clearSteer` keep one directive per tree in `agboss_tree_fences.pendingSteer` — refused, nothing written, for an
  erased, erasure-blocked, cancelled, stopped or held tree in one transaction with the steer's status-history
  document (trigger `steer`); the steer's owner and thread are kept where the document has none; a claim and a clear
  are one conditional command each; `markErased` and an erasure's data map clear it. `ExecutionHistoryRepository.recordSteer`
  merges by `steerId` into the document's `steers` (beside the record's text, its actors in `actorIds`), kept by a save
  and by a payload compaction. A record's `treeSummary` (agbossjs/agboss#1550) is kept verbatim.
- **A cancel bound to a hold's epoch** (agbossjs/agboss#1552): `requestCancel(tree, transition, { expectedHoldEpoch })`
  answers a `boolean`; bound, its one conditional command matches only a tree held at exactly that epoch with no lift
  latched (`holdReason` set, `liftAt` null, `holdEpoch` equal) and upserts nothing — `false`, with no mark and no history
  document, for a tree lifted, cleared, held again or never held.

### Fixed

- **An erased tree takes no mark, and `markErased` clears the framework's hold** (agbossjs/agboss#1604): `requestPause`,
  `requestCancel`, `requestStop`, `unpause`, `raiseFrameworkHold`, `latchHoldLift`, `clearFrameworkHold` and `clearSteer`
  of a tree whose fence document has `erasedAt` refuse with `ExecutionError.Erased` (naming the tree and the writer, never
  a value) and write nothing — no mark, no free-text reason, no status-history document. A mark's single command carries
  `erasedAt: null` in its filter, and an unmatched upsert or update is told apart by reading the document (erased: the
  refusal; a concurrent first write: the mark runs once more); a mark with its history document reads the refusal first in
  its transaction, which a `markErased` landing meanwhile conflicts with. `markErased` unsets `holdReason`, `holdBuild`,
  `heldAt` and `liftAt` with the pause reason and the pending directive (`holdEpoch` and the fence stay), on every call.

## [0.1.2] — 2026-12-10

### Changed — breaking

- **The package declares the core it was built for exactly** (agbossjs/agboss#1043): `"@agboss/core": "0.1.2"` in place of `^0.1.1`, because a release of the 0.1 series may change a store contract and the number does not say so. 0.1.2 starts from a clean `baseline_0_1_2` schema: there is no migration from the 0.1.1 schema, and a database made by 0.1.1 fails the start with `MongoSchemaIncompatibleError` (`mongodb.schema-incompatible`) before anything is read or written. Start on an empty database.
- **A tree's marks moved off the lease document** (agbossjs/agboss#1336, ADR-0037): the cancel request, the stop, the external pause with its fence and the framework's hold are fields of the tree's own `agboss_tree_fences` document, which no lease operation writes — a root's renewal never meets the fenced writes of its children, which write the fence document to lock the marks they read. A mark made before the tree's first `acquire` makes no lease document: the first acquire is token 1. A reclaim under an `Immediate` pause carries the fence to the new token in one transaction. No data of 0.1.1 is migrated (clean `baseline_0_1_2`).

### Changed

- **`compactPayloadsBefore(cutoff, limit?)` on MongoDB** (agbossjs/agboss#865): the optional `limit` of the execution history contract bounds one look (at most `limit` documents, none at 0 or below, the rest on the next look); without it the store still compacts every candidate, in batches. `MongoSchemaIncompatibleError` takes a `cause` like every error of the package.

### Added

- **The history's `query` is a keyset on the server** (agbossjs/agboss#1030, #865): `(startedMs, tenantId, executionId)` ascending, byte-ordered, no `skip()` and no sort in memory, with the filters tenant, period, workflow, route signature, status, feedback and anomaly, each on its own compound index. `appendFeedback` and `markAnomaly` are one conditional update each, `save` keeps the document's own feedback, anomalies and first start, so an entry is never lost to the save that ends an execution or to `compactPayloadsBefore` (a compare-and-set on the document's revision), in either order. `ExecutionHistoryStatus.Running` header rows can be removed with `deleteRunning`. The paging by position (`listing-window`) is gone.
- **The framework's hold of a tree** (agbossjs/agboss#1458): `raiseFrameworkHold`, `latchHoldLift`, `clearFrameworkHold` and `listFrameworkHolds` on the lease store — its own slot of the fence document beside the operator's pause (reason, build, `heldAt`, `liftAt`, a `holdEpoch` that only rises), listed by keyset on a partial index.
- **Resume across a deployment** (agbossjs/agboss#1465): the build and snapshot store behind `ExecutionRecordRepository.builds` (`agboss_snapshots`, `agboss_builds` with a rank drawn once per build under a unique index, `agboss_build_instances`, `agboss_execution_builds`), the child queue keeps the build of a queued child and claims by eligibility in one atomic command. Removed: turn scoring (`agboss_execution_scores`) and config versions (`agboss_config_versions`, `rememberConfig`, `configSnapshots`); the scoring methods refuse until the core drops them (agbossjs/agboss#863).
- **Actor anonymisation** (agbossjs/agboss#1471, decision 118): `MongoPausedExecutionRepository`, `MongoExecutionHistoryRepository` and `MongoExecutionRecordRepository` implement `anonymiseActor` over the six actor-bearing collections (`agboss_pauses`, `agboss_pause_notices`, `agboss_paused_executions`, `agboss_pause_answers`, `agboss_thread_status_transitions`, `agboss_execution_history`), found by the multikey `actorIds` index (`by_actor`, `{ tenantId, actorIds }`) and rewritten with the core's walkers, one document per transaction; the rewrite is recorded first in `agboss_actor_rewrites`. The same stores bind the key (`bindActorKeyring`) and refuse to write an anonymised actor back: the rewrites of the tenant are read in the write's own transaction and the core's `ActorGuard` maps the value (`ActorKeyMissingError` / `ActorKeyMismatchError` fail closed). `openPausesOf` answers the pauses an actor is assigned to. A paused run's document now carries its `tenantId` and `threadId`. An owner's erasure selects documents of the owner's threads (those its thread documents and its claims' fences name) that carry no owner too, and never another owner's.

  The guard's read and the write are one transaction at every site, and a guarded write and an anonymisation meet on a marker document (`agboss_actor_markers`) so neither slips past the other; `claimExecutionId` records a thread's owner once in `agboss_thread_owners` and refuses another owner's thread (`ExecutionError.ThreadOwnerMismatch`); an owner's erasure selects its threads by those records alone, deleted when the job finishes.

- **Erasure guards and children** (agbossjs/agboss#1471, D25, D139): a pause open (`findOrCreateByStepKey`) and a checkpoint `put` / `putWrites` refuse an erased tree inside their own transaction; a stored fenced-effect result carries its tenant, tree, owner and thread, an outbound call its owner and thread, so an owner's or a thread's erasure reaches them; the notices of a pause and the messages of an A2A task are deleted with their parents by `(tenantId, pauseId)` / `(tenantId, taskId)` in one transaction per batch, children first; the idle-thread sweep pages by the keyset `(lastActiveAt, tenantId, threadId)` from where its last look stopped. `MongoCheckpointSaver implements LatestByStepCheckpointSaver` on the core's `stepOf` (agbossjs/mongodb#53).
- **Erasure, the lease store's part and the data maps** (agbossjs/agboss#1471, #1469, #1470): every store class declares a `static dataMap` over its own collections and an `eraseData` that executes it by the keys it declares (a tenant, an owner, a thread, reached through the fence documents' roots and the tree's execution ids); the lease store keeps durable erasure jobs and blocks (`agboss_erasure_jobs`, `agboss_erasure_blocks`), claims an execution id once with its owner and thread and refuses it for a blocked scope or an erased tree, sets the irreversible `erasedAt` of a tree's fence document, and holds the anonymised actors' rewrites (`agboss_actor_rewrites`). A fenced write, a history save, a tree key and a queued child refuse an erased tree inside their own transaction.
- **Channel polling and the hold deadline shift on the pause store** (agbossjs/agboss#1492, #1458): the poll fields of a pause are fields of its document (`nextPollAt`, `pollClaimedUntil`, `pollClaimToken`, `pollAttempts`, `pollConsecutiveFailures`, `lastPolledAt`; `null` when none) with the partial index `by_next_poll`; `markSentByTenantIdAndPauseId` takes `nextPollAt`; `findDuePolls`, `claimPoll`, `reschedulePoll`, `releasePoll` and `resolveOnPollByTenantIdAndPauseId` (`PauseResolution.DecidedOnPoll`) are compare-and-sets by the claim's token, and `shiftForHoldByTenantIdAndPauseId` moves a pause's deadlines once per hold epoch.

### Fixed

- **A stored value of the wrong type or too deep is `StoreError.UnreadableRecord`** (agbossjs/agboss#1230): the readers of the pause record and closing, the paused run, the history record, the fenced result, the mesh request, the audit event, the A2A task, message and direct message, and the execution tree value read their documents with the core's `readStoredValue` / `parsedStoredJson` — a BSON Binary, number or object where a text belongs, JSON that is not an object, and a text nested deeper than `MAX_STORED_JSON_DEPTH` fail with the coded error naming the record and its ids, never a raw `ZodError`, `TypeError` or `RangeError`, and never a value. The actor stores' own parses of stored JSON read the same way.
- **The queue watch's close** (agbossjs/agboss#1254, #1348, #1349): a loss of the stream a reopen adopted, during its reap, started a second reopen whose promise the first one's end cleared — `close()` now clears the field only if it is still its own and waits for every reopen; a second `close()` returns the first one's promise, so every `close()` resolves only after the stream's cursors are killed; a driver internal reshaped into a throwing getter is the internal missing, thrown as `MongoDriverInternalsError` with none of the driver's text.
- **The first real MongoDB run of the 0.1.2 stores** (agbossjs/agboss#1472, agbossjs/mongodb#55): `pauseOf` of the lease store gives the framework's hold beside the pause and the fence (it read the fence document and dropped the hold); the first start of a history record stays when a later save of the record names another; a stored fenced-effect result's business-key fingerprint is a payload, nulled by an erasure with the result; a snapshot is swept unless a build was registered strictly after the cutoff; the errors the framework itself raises inside a write's transaction (an erased tree, an erasure in progress) reach the caller as they are, never as `OutcomeUnknown`; the indexes of the erasure's selects (the tree fences, the fenced results, the threads, the thread owners, the execution ids, the snapshots, the A2A tasks and direct messages, the build stamps) are answered by an index, never a collection scan. The `agboss_tree_fences` indexes `by_owner` and `by_thread` are no longer partial: a partial index is not used for an owner asked as `[ann, null, ""]`.

  The child queue's watch and the stores called from a step's body (the fenced effects, the outbound calls) take the connection itself, not the effect guard's proxy of it (#1459): behind the proxy the watch never opened and a fenced write was refused as an unprotected write in the step's body, which failed every fault scenario that charged.

## [0.1.1] — 2026-12-03

The first published version. An application runs on MongoDB alone: several instances — each its
own process, no shared disk — share every durable store on one replica set (or sharded cluster).
`0.1.0` in `package.json` was never published; every entry below is against the pre-release
builds, so only a store or a test written against `main` of this repository changes.

### Changed — breaking

- **The pause store holds `Date`s and calls the core's pure transitions** (agbossjs/agboss#1307, P6b): every
  time of a pause, its notices and the answer log is a `Date`; the store's own copies of the rules
  (`decideChange`, `resolveChange`, `timeoutChange`, `reassignChange`, the notice plans, the cap) are gone
  and the core's are called, so the stores cannot diverge. The types `PauseChange` and
  `PlannedNotice` are no longer exported by this package: import `PauseTransition` and `PlannedNotice`
  from `@agboss/core/stores`. The fields a query
  reads are BSON Dates in every document, the JSON a record keeps is canonical ISO text read back in that
  spelling only, and an Invalid `Date` is refused (`StoreError.UnreadableRecord`) before anything is
  written. The answer log's `askedAt` is a BSON Date (a database made by an earlier unreleased build with
  text there is recreated: no migration, a hard break). `MongoDriver`'s `database` is `string | EnvRef<string>`.
- **The pause store on the core's pause train** (agbossjs/agboss#1307, #1324): `extendByTenantIdAndPauseId`
  is `changeTimeoutByTenantIdAndPauseId` — a deadline may move either way, be set over none or be
  taken away (`expiresAt: null` in the document), over the deadline the caller read and the pause as it
  was read (`seen`); the notice kind is `timeout-changed` and it keeps the change's own `actor` and
  `changeReason` in its mailbox. `decide…` takes a required `seen` and applies only while the
  deadline is ahead; `resolve…` an optional one; `reassign…` compares `seen` whole (trail length,
  assignees, deadline, `isSent`). The counts and the cap are the record's own (`escalationLimits`,
  `maxExpiresAt`), read in the transaction of the write and narrowed there by a move's destination
  (`narrowedLimits`); `markSent…` tells a pause changed in place during its first send what it owes
  (`reassigned`). The listing filters `channel`, `assignee`, `externalRef` and the cross-tenant
  `findPageOfAllTenants` come with the indexes `by_status`, `by_channel`, `by_assignee` and
  `by_external_ref`.

  Migration: run `agboss-mongodb migrate` (idempotent) for the new indexes. A pause written before has
  no `firstAskedAt` or `escalationLimits` and is unreadable (fail closed); a component of kind
  `question` or `reply-interpreter` too (renamed `external-task`, `channel-interpreter`, no legacy
  reader): drain the open pauses or rewrite them by hand — filling the limits would loosen the ones a
  target had.

- **One 0.1.1 baseline schema, version 1** (agbossjs/agboss#1321c): `MIGRATIONS` restarts at `{ version: 1, name: "baseline_0_1_1" }`, every collection and index 0.1.0's versions 1-4 made. A 0.1.0 database is not migrated, and the migration no longer fills the pauses' `channel` from their records. Each store train that changes the schema adds the next version, when the train is cut.
- **The pause and record stores follow the core's `main` contracts** (agbossjs/agboss#1321, #1307, #1310, #1341b): a pause is found by its `target` (`PauseFilter.target`; each pause document copies `target`, the `by_tenant` index is `(tenantId, status, target, seq)`), is reassigned in place or to a replacement through `PauseReassignmentChange` (a pool of `assignees`, a `reassigned` chain-of-custody entry, `seen`, `due`, `timeout`, `to`, `maxReassignments` / `maxExtensions`, each checked in the transaction of the write) and extended with a `timeout-changed` entry under `maxExtensions`; `markSent…` takes the channel's `externalRef`; a change of the chain of custody rewrites the pause's record; a `reassigned` notice carries what moved, its assignees included. `completeUnlessInterrupted` writes a finish only while its tree's lease document carries no stop or cancel mark, read after a write to that document in the finish's own transaction. The 0.1.0 readers are gone with their migration: a pause without `kind` is refused, the `channel` backfill (`fillMissingChannels`) does not exist. No migration: the baseline changed.
- **The stores follow the core's 0.1.1 contracts** (agbossjs/agboss#1321, #1317, #1319, #1320, #1341, #1307, #1310): the baseline schema (version 1) grows the fields, collection and indexes below — no migration of a 0.1.0 database. The stores import their contracts from `@agboss/core/stores`. `MongoFencedEffectRepository` extends the core's `FencedEffectRepository` (no settings, no transaction argument): the work is handed no transaction and writes through `connection.requireTransaction()` (or `requireMongoTransaction()`); results, a scope's mark and a business key's lock carry `expiresAt` (the mark and the lock keep the latest of their keys, `null` over any date) and `deleteExpired(now)` removes what is due; a business key is looked up under the previous secret's digest too. `MongoOutboundCallRepository` takes the `expiresAt` of `markCompleted` / `markFailed`, pages as `Page<OutboundCallRecord>` (`cursor`, `nextCursor`) and sweeps with `deleteExpired(now)`; a refused write is `ExecutionError.Fenced` (`fencedRefusalOf`). `deleteExpired` replaces the `delete…Before` retention methods of the audit log (an ended tree's events only), the history, the mesh requests, the A2A tasks (per endpoint's cutoff) and the direct messages (per endpoint, completed before the cutoff). The A2A tasks, messages and direct messages carry their `endpoint` (indexes `by_endpoint`) and `cancelRequestedAt` reads back as a `Date`. Mesh requests are held by an attempt under a lease (`attemptId`, `lockedUntil`, `renewLease`, fenced `saveResponse` / `deleteByKey`, takeover of a lapsed lease by the same request, `deleteExpired` by `expiresAt`). The cost ledger counts tokens (`findUsageByCounter`, `findLimitByAccount`, `saveLimit`); the child queue keeps `placement` and `excludeInstanceId` (`findQueuedIsolatedWorkerChildren`, `claimIsolatedWorkerByTenantIdAndExecutionId`, `withdrawByTenantIdAndExecutionIdIfQueued`); records and summaries name their `workflow` and `memory`, the history's period listings page by position. A reassigned pause's replacement is made as the core makes it (`assignees`, `actor`, `reason`, an expiry's `due`, a `reassigned` entry in its trail); a decided-on-expiry answer has no `actor`.
- **The connection is the storage's, not the environment's** (agbossjs/agboss#1324): `MongoConnection`
  reads its settings from the application's `@DatabaseStorage({ driver: MongoDriver({ url }) })` (or a
  settings object a script or a test gives); the `mongodb…` environment fields, `environmentFields` and
  the assembly check on them are gone, `MongoDriver`'s `schemaSetup`, `transactionReadConcern`, `database`
  and `timeouts.watchLiveness` are where they went, and `allowLiveLeases` is the connection settings'
  and the migrate command's `--allow-live-leases`. An application with no MongoDB storage and no
  settings fails with `MongoSettingsError`. A store class listed in `providers` beside a `storage` is
  `[storage.providers-conflict]`. The fault set names its database in `storage` (`FaultStoreSet.storage`).
- **The store errors are the core's `StoreError` variants** (agbossjs/agboss#1325, #909): a lost answer is `StoreError.OutcomeUnknown` (`store`, `operation`, `source`; a commit or a single write passes `StoreError.CallTimeout`, a variant of its own now, as it is — test both with `isStoreOutcomeUnknown(error)` from `@agboss/core/stores`); an unreadable stored record is `StoreError.UnreadableRecord` (`store.unreadable-record`, was `stored.unreadable`); an entry the ledger may have pruned is `StoreError.LedgerEntryExpired` (`store.ledger-entry-expired`, was `cost-ledger.entry-expired`); a write after its tree's cancel is refused with `cancelFencedOf(key)`, an `ExecutionError.CancelFenced`; minted ids that are all taken are `ExecutionError.ThreadIdsExhausted`. The `Stored…`, `Store…Error`, `CostLedger…Error` and `ExecutionCancelFencedError` classes are gone from the core. No migration.

### Changed

- **`answeredBy` is who answered, `answerer` is who may** (agbossjs/agboss#934, #39) — a pause's
  record, its answer, the answer log and the kept history read as the core names them now;
  documents written by 0.1.0 (`answeredBy` the kind, an answer's `answerer` the person, a log
  entry's `responder`) read with the new names, nothing is migrated. `PauseAnswerRecord.answeredBy`
  is the person now: see the core's "Breaking (silent)".
- **One options object for every error, `Turn` to the end** (#906, completing #890; #35, #38) —
  every error of the package is made from one options object whose keys are its own properties,
  with a `cause` (kept as `.cause`) and a literal instance `code`. The store contract's `lastTerns`
  is `lastTurns`, a summary's `fromTernId` / `toTernId` are `fromTurnId` / `toTurnId` (the core's
  `Turn` names; no `Tern` stays in the API report); the documents are unchanged. A paused run stored
  under `ternId` is read as `turnId`; a stored paused run, pause, pause answer or history record that
  cannot be read is refused with its ids and the invalid field paths (the schema's error as
  `cause`), never with the stored run in the message (its `startInput` may hold PII).
- **A versioned schema, one setup enum, the store bundles** (#891, API review G11; #33, #36) —
  `agboss_schema` holds one document `{ _id: "agboss", version }` (version 1: every collection with
  the simple collation, every index and the ledger's pruning mark). `migrateMongodb({ url, database?,
signal? })` (a `MongoMigrationReport { database, applied, version }`) and `npx agboss-mongodb
migrate [--database <name>]` create and migrate it: idempotent, concurrent runs end in one
  schema, a newer schema is refused (`MongoSchemaTooNewError`, `mongodb.schema-too-new`).
  `schemaSetup: SchemaSetup` (the core's, re-exported; `MongoConnectionSettings.schemaSetup` /
  the environment's `mongodbSchemaSetup`: `check` | `migrate-on-start`) decides what a start does:
  the default `Check` creates nothing — a pod needs no right to change the schema — and fails with
  `MongoSchemaMissingError` (`mongodb.schema-missing`) naming what is missing; `MigrateOnStart`
  migrates first. The command resolves the database as `MongoConnection` does (`--database`, then
  `MONGODB_DATABASE`, then the URL's database, then `agboss`) and accepts `--flag=value`. It prints
  no credentials: stderr passes through `withoutPasswords()`, and a usage error names only a known
  flag. `MONGODB_STORES` (every store) and `MONGODB_DURABLE_STORES` (without the leases, the child
  queue, the rate limits, the fenced effects and the outbound calls: beside `@agboss/redis`'s
  `REDIS_COORDINATION_STORES` and `provide(EXECUTION_ID_STORE, MongoExecutionLeaseRepository)`).
  `deployment()` is split into `topology()` (a report) and `requireSupportedTopology()` (throws);
  the errors are `MongoDeploymentError` (`mongodb.deployment-unsupported`), `MongoDurabilityError`
  (`mongodb.durability-insufficient`) and `MongoCollationNotSimpleError`
  (`mongodb.collation-not-simple`). A failed start closes the client and is not memoised: the next
  `onInit` reconnects. `MongoCheckpointSaver.put` takes LangGraph's full signature (`newVersions`).
- **The core's #890 (API review G8)** — the stores import what they are written with from
  `@agboss/core/stores`; `MongoExecutionRecordRepository`'s methods name the core's record types
  (`Turn`, `NewTurn`, `TurnOutcome`, `NewThread`, `Summary`, `NewSummary`, `ConfigSnapshot`,
  `VersionScore`, `PauseAnswerRecord`), no local aliases; `MongoFencedEffectRepository.runOnce` (was
  `saveResultIfAbsent`; an application injects `FencedEffects`), `deleteByResolvedAtBefore`
  (pauses) and `deleteByCreatedAtBefore` (mesh answers); `ThreadIdsExhaustedError({ generator,
tries })`, `ExecutionFencedError.of(…)`; each error's static `code` is its literal.
- **The core's #889, the execution audit log** — `MongoExecutionLeaseEventRepository` is
  `MongoExecutionAuditLogRepository` (the contract `ExecutionAuditLogRepository`, its records
  `ExecutionAuditEventRecord`); `Collections.ExecutionLeaseEvents` is `Collections.ExecutionAuditLog`
  and the collection keeps its name, `agboss_execution_lease_events`: nothing is migrated. A history
  record kept before #889 keeps its copy of the log as `leaseEvents`.
- **The core's #847, the lease surface** — a lease document stores `token` (a document written by an
  earlier build names it `leaseEpoch` and is still read by it: held, expired, released and finished
  leases alike; every write of a lease stores `token` and unsets the old names); a store's clock is
  read by `StoreClock.source` (the database's `$$NOW` for the leases) — an `isDatabaseTime` read
  would have taken the host's clock; `finish` is `retire`, `saveExecutionIdIfAbsent` is
  `claimExecutionId`, `findQueueDepth` is `countByStatus` (`ChildExecutionQueueCounts`).
- **The core's #834, #817, #825, #810** — the connection's environment fields are made by
  `EnvironmentField`'s helpers; `MongoCostLedgerRepository.saveAll(counters, entries)` takes ledger
  entries only (`assertLedgerEntries`, a `Date` to the millisecond, `costUsd` a `Usd`) and prunes
  with `deleteByMadeAtBefore(cutoff)` (was `deleteEntriesByMadeAtBefore`; an invalid cutoff is
  `CostLedgerCutoffInvalidError`, `cost-ledger.cutoff-invalid`, nothing pruned, the mark never
  lowered); every store declares one `static store = { backend: "mongodb" }`, the A2A task store
  too; a fencing store checks a key's name, business key and fingerprint decision at its entry
  (`FingerprintRequiredError` before any command); `findAllByTenantIdAndStatus({ tenantId, status,
limit, after? })` is keyset-paged on `seq`, its limit and cursor checked (`RangeError`); a lease-log
  document of before is read under the new names in place (`superseded` → `attempt-superseded`,
  `lease-superseded` → `lease-closed`, `supersededLease` → `closedLease`); `FencedEffectKey` is
  `EffectKey` and `fencedKeyIdentityOf` is `effectKeyIdentityOf`; an A2A task keeps a trusted task's
  `meshBodyHash` (an optional field: a task saved before reads as untrusted, charged the contract
  price) and its status's `errorDetails` and `spentUsd` — a status with a field the store does not
  know is refused on read, never read without it.
- **The connection, its settings, the command, and the order and numbers of the writes are mutation-tested too** (agbossjs/mongodb#99, written agbossjs/agboss#99 as the changelog check reads it; part of agbossjs/agboss#1213): `local-order.ts` and `sequence.ts` (`ordering`), `settings.ts` (`settings`), `cli.ts` (`cli`) and `mongodb-connection.ts` (`connection`) are four more shards of `scripts/mutation-shards.mjs`, at 100 % killed or justified like the other ten; CI runs each as its own `mutation` job and the nightly run covers them, and none of the five is left in the list of files no shard mutates. The stores behave as before; the command line's arguments are read by a simpler loop with the same results, and the connection no longer tests whether the error of a commit it read is the one of unknown outcome (it always is).
- **Every mutation shard is run to its end, and a Timeout of it counts as killed only when it is a proven hang** (agbossjs/mongodb#103, written agbossjs/agboss#103 as the changelog check reads it; agbossjs/agboss#1367): a Timeout counted as killed and hid survivors in the `leases` and `migrations` shards. The conformance suites of a shard are chosen by `MUTATION_SHARD` (a `testNamePattern` overrode Stryker's per-test filter on every mutant, so a mutant covered by two tests ran them all), `timeoutFactor` is 3 and each shard has its own `timeoutMS` (`scripts/stryker-timeouts-ms.mjs`, 120 s at least), and `scripts/stryker-timeouts.mjs` (the core's, as it is) fails a shard on a Timeout the clock ended, a RuntimeError or a CompileError that is not in `scripts/stryker-proven-hangs.json`, and on an entry no mutant matches; a Timeout of Stryker's hit limit (a loop that does not end) is counted, not listed. The cache of a shard's incremental run is keyed by the limits, so a change of them runs every shard cold. Two more shards (`a2a-direct`, `checkpoints`), the shards' own test-infrastructure fixes (a mutation run shortens the servers' transaction lifetime to 10 s, so a mutant killed inside a transaction does not hold the next one's database for a minute; the `pauses` and `money` shards run two mutants at a time), and the tests that kill what the first complete runs found; no store behaves differently. Two stop checks that were read once outside their loop (the liveness watch's and the queue watch's reopen) are read in it.
- **A Stryker Timeout of the clock that is not listed is run again alone, the list holds one hang, and a mutation run puts the transaction lifetime back** (agbossjs/mongodb#103, written agbossjs/agboss#103 as the changelog check reads it; agbossjs/agboss#1367): 12 of the 13 entries of `scripts/stryker-proven-hangs.json` were Killed in 0.3-11 s when run alone and in both runs of CI at concurrency 1; which static mutants end as Timeouts moves from run to run on a loaded runner, so the list only hid it. They are deleted. `scripts/stryker-timeouts.mjs --rerun` (the core's, with its helper `scripts/stryker-rerun.mjs`, byte for byte; wired into `ci.yml` and `mutation-nightly.yml` for every shard) runs each unlisted Timeout of the clock again alone in a fresh Stryker process: Killed passes with a note; Survived, a second Timeout, an error or a missing mutant fails. The one entry left, `close-bounded.ts` `missingDriverInternal` `true`, ran to the limit on CI in 2 of 2 runs (330 s and 341 s, the whole shard takes 20-30 s) and never alone, locally or in a Linux container (5 of 5 Killed in 17-29 s): its proof says so, and that its cause is open. `npm run test:mutation` goes through `scripts/mutation-run.mjs`, which sets every member's `transactionLifetimeLimitSeconds` to 10 s for the run (it was set by the tests' global setup and never put back) and sets each back to what it was when the run ends, whatever its outcome. Test-only and CI changes; no product behaviour changes; no migration.
- **The execution tree store is a mutation shard at 100 %, and its "not sharded" reason is gone** (agbossjs/mongodb#105, agbossjs/mongodb#110, agbossjs/agboss#105): the new `execution-tree` shard mutates `mongo-execution-tree.repository.ts`: `saveIfAbsentInTree` (one upsert with `$setOnInsert`), the read of a key and its unreadable text, and the delete of one tree. The reason the file was left out ("its writers hold the lease") was false: the public `ExecutionTreeRepository.saveIfAbsent` is called by user code in any execution of the tree, a child on any instance, with no lease of the root, and the child-failure claim of the core's re-entry is written by passes that overlap during a lease takeover, so the store's own upsert is the only guard. A race test now has 4 writers on connections of their own, released together, save one key: exactly one wins and its value is kept. The race test of the record store ("a thread id created on several instances at once is created once: its first owner is kept") now reads the thread's changes from the server: one insert and no other write of the id, the stored owner the insert's, so a read-then-replace of the caller's own id fails it, not only the `insertOne` spy. No behaviour changed.
- **The reasons for the files no mutation shard covers say what the files are** (agbossjs/mongodb#105, agbossjs/agboss#105): `src/stores/bundles.ts` is two lists of store classes for `@Application({ providers })`, not "a read-model of records"; `record-scores.ts` is named as the config snapshot's upsert by its own hash, which only feeds a diagnostic (the drift warning and the listed snapshots), so no run depends on which writer lands first; the audit-event and history documents are read-back parsers, not inserts; `record-documents.ts` also holds one read of a `seq`. No behaviour changed.
- **The A2A task store, the mesh request store and the execution record store are mutation-tested at 100 %** (agbossjs/mongodb#105, agbossjs/agboss#1213, agbossjs/agboss#1367): three new shards, `a2a-tasks` (`saveIfAbsent`: of several pods accepting one message exactly one saves it; `compareAndSetStatus` on a non-terminal state: of several writers at one version exactly one lands; the message and reply claims, the page of `list`, the retention sweep), `mesh-requests` (`saveIfAbsent`: of several instances admitting one idempotency key exactly one inserts it) and `execution-records` (`completeIfStatus`: the paused to running mark of an answer that reaches any instance, written with no lease, lands once; a thread id is created once, a minted one never handed out twice). Each once-only claim has a test in which several instances race on connections of their own, released together; a read-then-write in place of the claim fails it. The execution tree store stays unsharded, and its reason now names each writer of `saveIfAbsentInTree`. Part of agbossjs/agboss#105.
- **`findClosedByResolvedAtBefore(cutoff, limit, after?)` returns a page with a cursor** (agbossjs/agboss#939, core #977) — the pauses the retention's `deleteByResolvedAtBefore` would remove are listed `limit` (1 to 1000) per page in the store's insertion order, `after` the `next` of the page before (the insertion sequence, as `findOpenAfter`'s), so a backlog closed in one millisecond or not is read whole, page by page, before anything is removed; the page's `next` is set only when more follow. A cursor that is not one is a `TypeError`.
- **`MongoCheckpointSaver.latestByStep`: a marked thread's latest checkpoint is one indexed find**
  (agbossjs/agboss#962): the core's optional `latestByStep` — the checkpoint of a thread's namespace
  with the greatest `metadata.step`, ties by `checkpointId` by byte, a missing or non-number step
  counting as -2 — is one sorted `findOne` on the new `latest_by_step` index
  (`{ threadId, namespace, step: -1, checkpointId: -1 }`). `step` is written in the checkpoint's own
  document by `put` (one replace). Schema version 2 (`0002_checkpoint_latest_by_step`) makes the
  index: run `agboss-mongodb migrate` before deploying. A checkpoint written before has no `step`: the
  first `latestByStep` of its thread and namespace gives each one (one indexed look finds none
  missing afterwards), so no data migration runs at deploy. On 10 000 checkpoints a read went from the
  whole-namespace list and sort (3.7 s) to one document examined (1.4 ms). The core's `StoreCapability.LatestByStep`
  conformance case joins `store-conformance` at the next core repin.
- **Changelog entries are fragments** (agbossjs/agboss#981): a PR adds `changes/<issue>-<slug>.md`
  instead of editing `CHANGELOG.md`, and `scripts/changelog-assemble.mjs` folds them into the release
  section (`changes/README.md`). CI fails a PR that edits `CHANGELOG.md` unless its branch is
  `release/*`. Nothing for an application using the package.
- **On the core's pause contract of agbossjs/agboss#942, #1099, #1148 and #941** (agbossjs/agboss#1064):
  `extendByTenantIdAndPauseId` takes a `PauseDeadlineChange` and is one compare-and-set over the
  deadline the caller read (`previousExpiresAt`) to a later one, while the stored deadline is after the
  caller's `at` — the loser, and a write after the deadline, get `undefined` and write nothing;
  `findPendingByExpiresAtBefore` and `findPendingByRemindAtBefore` take a keyset `after`
  `(at, tenantId, pauseId)`; `renewNotice` renews a notice claim while its receiver runs, only for its
  token and while it holds, never earlier than it was (agbossjs/agboss#1131). The checkpoint saver
  declares `StoreCapability.LatestByStep`, its ties by code point (agbossjs/agboss#1115: MongoDB's
  string order). No migration for these.

  **A write whose outcome the driver could not resolve is `StoreOutcomeUnknownError`**
  (agbossjs/agboss#1017, #1188) — the driver retries a lost `commitTransaction` and a retryable write
  once, and the server answers the retry from its transaction number, so after one reset nothing is
  unknown. What is still unknown after that — a commit that keeps `UnknownTransactionCommitResult` or
  fails as a transport error, a single-command lease write (`acquire`, `renew`, `release`, `retire`,
  `yield`, `reclaim`, `requestCancel`, `claimExecutionId`) that fails as a transport error or a write
  concern error — rejects with `StoreOutcomeUnknownError` (source `Transport`): under a lease the holder
  hands the tree over and the next one reads what was left. The work of a transaction is never run again
  for it, and a commit is no longer sent again until 120 s have passed. The fault suite's MongoDB set
  declares `resolvesCommitByRetry` (scenarios 23 and 23b).

- **The README says what a `kill -9` mid-transaction costs** (agbossjs/agboss#1103, item 4): the killed
  pod's transaction stays open on the server and keeps its documents locked, so another instance's
  change of that pause waits for the server to abort it, about 60 s (`transactionLifetimeLimitSeconds`);
  nothing is lost, nothing is left to clean up.
- **`migrate` refuses while an execution lease is live** (agbossjs/agboss#1104, ADR-0034) — a schema
  upgrade is stop every old instance, migrate, then deploy. With migrations pending on an already
  migrated database, `agboss-mongodb migrate` / `migrateMongodb` find the execution leases that are not
  released, finished or superseded and expire after the server's clock: if there is one nothing is
  applied and the run fails with `MongoLiveLeasesError` (`mongodb.live-leases`, `count`, up to 5
  `holders`); `--allow-live-leases` / `allowLiveLeases: true` migrates anyway. A database at this
  version stays a no-op, exit 0. An idle old instance holds no lease and is not seen; as the
  backstop, a channel-filtered page of pauses now gives a pause with no `channel` (one an old instance
  wrote after the migration) its channel from its record. A start with `SchemaSetup.MigrateOnStart`
  is held to the same rule (agbossjs/agboss#1260). The README says stop, migrate, deploy and where a pre-upgrade hook is still right.
- **The package meets the core's quality bar** (agbossjs/agboss#1213): the money-path modules — the lease document, its fence and cancel mark, the fenced effects and outbound calls, the pause store and its notices, the ledger and its pruning mark, rate limits, the child queue, the schema, its migration and its live-lease guard, the store-call bound, and the classification of a write's outcome — are mutation-tested with Stryker at 100 % killed or justified (`MUTATION_SHARD=<shard> npm run test:mutation`; CI runs each shard incrementally, cold when its setup changes, a nightly run cold); `npm run check:static` is the cheap half of the gate (the root allowlist, knip, the README's ts blocks checked, lint, types, the API report); the lint forbids `@agboss/core/internal`, the core's testing entries in `src/`, a faked interrupt and a synchronous child process in a test. The stores behave as before. Two states no transaction can reach now fail closed instead of passing silently: a pause's sent mark that matched no pause, and a renewed notice claim with no end. The lint keeps typescript-eslint 8.73's `no-unsafe-class-instance-assignment` off, as the core's project template does (agbossjs/agboss#1330): the driver types its options as classes.
- **The child queue's watch is mutation-tested too** (agbossjs/agboss#1213, agbossjs/mongodb#91): `queue-changes.ts`, `queue-watch.ts`, `queue-watch-cursors.ts` and `watch-client.ts` — the change stream, the cursors it knows of and the close that kills them — are the tenth shard of `scripts/mutation-shards.mjs` (`queue-watch`), at 100 % killed or justified like the other nine; CI runs it as its own `mutation` job and the nightly run covers it. The stores behave as before.
- **`engines.node` is `>=22.16.0`** (agbossjs/agboss#1226), as `@agboss/core`'s is: `node:sqlite` of Node 22.13 to 22.15 has no FTS5, which the core's `SqliteFtsConnector` needs.
- **`SchemaSetup.MigrateOnStart` follows the rule too** (agbossjs/agboss#1260, #1104, ADR-0034: no
  rolling upgrade across a schema change). A start with migrations pending on an already migrated
  database no longer migrates over live execution leases: it waits for them to lapse (twice the longest
  lease left on the server's clock: at least a minute, at most ten; a stopped single instance's own do)
  and fails with `MongoLiveLeasesError` while one is live, so a rolling restart over a running old pod
  is refused. No pending migration: no check. `allowLiveLeases: true` in `MongoConnectionSettings`, or
  `mongodbAllowLiveLeases: true` in the application's environment, migrates over live leases.

### Added

- **The direct A2A replies, shared by the pods** (#860; #32, #34) — `MongoA2ADirectMessageRepository`,
  the core's `A2ADirectMessageRepository`: a skill that answers with a `Message` keeps its reply
  once, and a resend of the same `messageId` to any pod gets it — never a second run or charge. The
  message's id is claimed among the A2A task store's messages (a claim of no task, `taskId ""`) in
  the same transaction as its document, so the one unique `_id` decides a race between a task
  message and a direct one in both directions. The retention sweep removes **completed** messages
  only: an attempt in flight keeps its document, its claim and its reply to come, however old; a
  takeover of a lost attempt accepts the message anew, its retention counting from the takeover.
- **The A2A tasks, shared by the pods** (#824; #17) — `MongoA2ATaskRepository`, the core's
  `A2ATaskRepository` on the replica set (`agboss_a2a_tasks`, `agboss_a2a_messages`): the same
  `messageId` sent to two pods at once starts one execution and both answer the same task;
  `GetTask` / `ListTasks` (with its `totalSize`) read any pod's tasks; the retention sweep removes
  finished tasks with their messages in bounded batches. Declares `backend = "mongodb"`: an
  application serving A2A on `MongoExecutionLeaseRepository` lists it, or assembly refuses it
  (`[a2a.task-store-not-shared]`). The fault store set keeps it, so the A2A scenarios run (#880).
- **A run's record by its id** (#808; #15) — `MongoExecutionRecordRepository.findByTenantIdAndRunId`,
  the core's new record contract method (an A2A task's read repair finds its root record however
  many later turns its thread has), on the new index `by_run (tenantId, runId, seq)`.
- **A child queued by one pod wakes the others** (#777; #9) — `MongoChildExecutionQueueRepository`
  implements the core's `watchQueued` with a change stream on the child queue (a document that
  becomes `queued`: an insert, a resume, a lost claim's requeue), started at the `operationTime` of
  a `ping` sent before the watch resolves, so a child queued once it is open is never missed. Idle
  on an empty queue (one held `getMore` per instance per 10 s); a stream the server ends is opened
  again after 1 s doubling to 30 s on the app's `Clock` and wakes the claimers once; a wake lost
  costs at most a sweep. Declared as `StoreCapability.WatchQueued`.
- **Autoscaling counts** (#485; #3) — `MongoChildExecutionQueueRepository.countByStatus()`: the
  queued and running children and the oldest queued one, in one aggregation, feeding
  `agboss.cluster.children.queued` / `.running` / `.oldest_queued_seconds`.
- **The ledger adds each entry once, and prunes under a mark** (#727, #732, #771, #798, #832;
  #8, #10, #12, #24) — `agboss_cost_entries`: each entry's id is inserted (`$setOnInsert`) in the
  transaction that `$inc`s the counters, so a repeated entry and two concurrent saves of one count it
  once. Each entry carries `madeAt` (indexed `by_made_at`; entries of before have none and are never
  pruned); the pruning mark is a document in the collection (`_id` `"\0pruned-before"`, never an
  entry's id). A save of an entry made before the mark that the collection does not hold fails with
  `CostLedgerEntryExpiredError` and adds nothing; a prune that deleted an entry a save holds
  conflicts with it, and the save runs again. The mark is made **with** its collection, in one
  transaction, never lazily: a missing mark — or `prunedBefore` not a date — makes every save and
  prune fail closed with `MongoLedgerMarkMissingError` (`mongodb.ledger-mark-missing`), nothing
  added or deleted, the message giving the remedy. A dropped `agboss_cost_entries` is never made
  again as "never pruned": when `agboss_cost_counters` exists the mark is written with `recreatedAt`
  and no `prunedBefore`, so a late pass cannot be counted twice (it was: 0.125 → 0.375).
- **Every store of the core on a MongoDB replica set** (#527, #527's scaffold #1; #2) —
  `MongoExecutionLeaseRepository` (one conditional single-document command per operation, expiry by
  the server's `$$NOW`), `MongoExecutionRecordRepository`, `MongoExecutionTreeRepository`,
  `MongoPausedExecutionRepository`, `MongoChildExecutionQueueRepository`,
  `MongoCheckpointSaver` (LangGraph's saver, one transaction per task's writes),
  `MongoFencedEffectRepository` (#500: one transaction — the lease locked by a write, the mark
  `$max`, a business key locked before the work), `MongoOutboundCallRepository` (#505, #508: one
  transaction per fenced method), `MongoExecutionAuditLogRepository`, `MongoCostLedgerRepository`,
  `MongoExecutionHistoryRepository`, `MongoRateLimitRepository` (one update pipeline on the key's
  document) and `MongoMeshRequestRepository`. One instance's fenced calls on one lease or key run
  in call order, as PostgreSQL's row locks queue them; "as appended" order comes from a sequence
  document, never a clock or an `ObjectId`.
- **The connection** — `MongoConnection` on the official `mongodb` driver (environment fields
  `mongodbUrl: Secret`, `mongodbDatabase`, `mongodbTransactionReadConcern`, `mongodbSchemaSetup`).
  **A replica set (or a sharded cluster) is required**: a standalone server fails the start with
  `MongoDeploymentError`. **Writes are `majority` on the journal and reads are `majority`
  from the primary**; a URL that asks for less (`w=1`, `w=0`, `w=<n>` or a tag, `journal=false`,
  `readConcernLevel=local|available`, a non-primary `readPreference`, `retryWrites=false`) is refused
  with `MongoDurabilityError`, listing every problem — never quietly overridden. A transaction
  reads at `snapshot` (or `majority`), commits `w=majority` on the journal and reads from the
  primary. Collections and their indexes use the simple collation; one with another is
  `MongoCollationNotSimpleError`.
- **One backend for the fencing stores** (#526) — the lease, fenced-effect and outbound-call stores
  declare `static store = { backend: "mongodb" }`; a mixed layout fails assembly.
- **The database's clock decides a lease's expiry** (#533, #745) — `$$NOW` inside each command that
  takes, renews, yields, reclaims, fences or closes a lease; an outbound call's attempt times
  (`attemptStartedAt`, `firstAttemptStartedAt`, `readAt`) are the `checkedAt` the fence wrote on the
  lease it locked, so a pod whose clock is days off cannot refuse (or allow) a `keyRetention` resend
  wrongly. No migration: the times live in the record; an intent written before has none.
- **Proved on a replica set** — the core's `storeConformance` over every store, the interleaving
  explorer, the linearizability checker, the fault suite (a pod reaches the primary by a direct
  connection through its own proxy; its sabotages run too) and a failover test, in CI shards.
- **The release workflow** (#691; #4) — a pushed tag `mongodb-vX.Y.Z` publishes to npm with
  provenance, only when the tag is the package's version, the commit is on `main`, the pin takes
  `@agboss/core` from the registry at a published version the peer range names
  (`.agboss-version.json` `source: "registry"`, `node scripts/pin-framework.mjs --registry X.Y.Z`)
  and `ci.yml` passed on that commit; a dry run on every pull request that touches it.
- **Cancel is a hard fence for effects** (agbossjs/agboss#909, #1117): once a tree's cancel request
  is durable (`MongoExecutionLeaseRepository.requestCancel`), a fenced effect and an outbound call's
  new intent or new attempt of that tree are refused with `ExecutionCancelFencedError` in the
  transaction that checks the lease — nothing written, nothing sent; a stored effect still replays and
  an undo's key is not refused. The mark is the field `cancelRequestedAt` of the tree's own lease
  document, **permanent**: every write of the document keeps it and no retention removes it. A cancel
  before the tree's first `acquire` writes a seed document (token 0, released, no holder): that
  `acquire` is token 1 with no takeover. A fenced write writes the root's document first (a child's
  key seeds its root's), so a cancel waits for the open transaction or commits before it and is read.
  **Schema version 4** (`execution-cancel-mark`): no collection, no index — run
  `npx agboss-mongodb migrate` before rolling out; a build of an older version refuses the database.

  `isCancelRequested(tree)` (agbossjs/agboss#1152) reads the mark: `cancelRequestedAt` of the tree's lease
  document, tenant-scoped by the document's key, a seed document counting — one majority read, nothing
  changed; the sweep ends a resting tree whose cancel died after its durable request by it.

- **The pause store's contract v2: deadlines, notices, not-taken answers** (agbossjs/agboss#938,
  step 4 of #910; core #958, #969) — `MongoPausedExecutionRepository` implements every method of
  the core's contract v2. **Schema version 3** (`pause-deadlines-and-notices`): `agboss_pauses`
  gains `expiresAt`, `remindAt` (BSON Dates), `expiryBound` and `channel` and the indexes
  `pending_by_expiry`, `pending_by_remind` (partial on `status: "pending"` and a date),
  `by_tenant`, `open`; the new collection `agboss_pause_notices` (one mailbox per pause and
  receiver, `headWrittenAt` and every notice's `writtenAt` BSON Dates) has `due`, `stale`,
  `by_pause`. Run `agboss-mongodb migrate`: a version-2 database keeps its pauses (each gets its
  `channel` from its record; idempotent, concurrent runs end in one schema), and an application at
  schema 2 refuses to start against it (`MongoSchemaTooNewError`). Every transition is one
  compare-and-set in a transaction with its notices — the deadline in the filter (`at` before
  `expiresAt` for a resolve, at or after it for an expiry), the notices appended by an update
  pipeline (`$ifNull` for a missing `notices`, `seq` the next place), never relying on a
  duplicate-key error inside a transaction; `noticeOnce…` reads the pause, then the pause's
  mailboxes, then appends. Claims, acknowledgements, retries and set-asides are one conditional
  command on one mailbox. The scans' cursor is the insertion sequence (a counter that only grows),
  so deleting the newest row and inserting another never reuses a number.
  `markPauseAnswerNotTaken` keeps the first entry's place in the order; `closeUntaken` keeps the
  first close's facts in `closedFirst`. `deleteByTenantIdAndThreadIdAndRunId` is one statement.
- **A pause can be reassigned** (agbossjs/agboss#946, #1064) — `MongoPausedExecutionRepository`
  implements `reassignByTenantIdAndPauseId` and `findPendingUnsentReassignedBefore`. A reassignment is
  one transaction: the old pause closed `Cancelled` / `Reassigned` (`reassignedTo`) by the compare-and-set
  of an answer's — pending, its deadline after `at` — and its replacement inserted `Pending` and unsent,
  a copy for the new assignee with `reassignedFrom`, `askedAt = at` and the step key
  `<original>~r<n>` (the lowest number no pause of the tree uses; the suffix is cut only from a
  replacement's key): of two racing reassignments, or a reassignment and an answer, one applies. The
  re-send scan reads the new partial index `reassigned_unsent` — `(askedAt, tenantId, pauseId)` over
  pending, unsent replacements — in its order, with the keyset `after`. The retention keeps a
  reassigned pause while its replacement is stored, and removes a chain oldest first, one link per
  sweep. The index is made by `agboss-mongodb migrate` (schema version 4); a pause's `reassignedTo`
  and a replacement's `reassignedFrom` and `askedAt` are fields of its document.
- **`MongoDriver`, and a tree's checkpoints deleted by their stored root** (agbossjs/agboss#1321d, #1321f): `@DatabaseStorage({ driver: MongoDriver({ url: secret("MONGODB_URL"), database, timeouts }) })` brings the connection and every store, with the lease store and the coordination stores named and `agboss migrate db` wired to `migrateMongodb` (`StorageMigrate`, refusing live leases unless `--allow-live-leases`); the environment's `mongodb…` fields stay for an application without a storage component. The `commandTimeout` and `idleInTransactionTimeout` options are PostgreSQL's and are refused with `MongoSettingsError`. `MongoCheckpointSaver.deleteThread(rootExecutionId)` deletes the thread and every thread whose stored `rootId` is it — never by a range or a prefix of thread ids: checkpoints and pending writes carry `rootId` (from `configurable.root_execution_id`; a thread that names none is its own root) and an index `by_root`.
- **Stop and pause marks, the status history and the cluster mirror on the lease document** (agbossjs/agboss#1341, #1321e): `agboss_execution_leases` keeps `stopRequestedAt` / `stopMode`, `isExternallyPaused` with its reason and mode, and `fencedThroughToken`; `requestStop`, `stopOf`, `requestPause`, `unpause`, `pauseOf` and `markedOf` (one read) are on the document. Every mark is ONE update pipeline the server runs on the document as it is, upserting it, and monotone in the update itself — no value is read by the client and written back: a stop's and a pause's mode only escalate (`$cond`: `immediate` stays `immediate` whichever of two concurrent requests arrives last), `fencedThroughToken` only rises (`$max`) and is never cleared, `cancelRequestedAt` is never unset, `stopRequestedAt` is set only when absent. A mark that carries a thread's status entry runs in ONE transaction with its `agboss_thread_status_transitions` document (the record store's `append`, `complete` and `completeIfStatus` write theirs in the transaction of the status change; `statusHistory`, `forgetStatusHistory`); a standalone `mongod` without transactions fails closed at start. The fenced-effect and outbound-call checks read the tree's ROOT document — also for a child's key — and refuse with `ExecutionPauseFencedError`, `ExecutionStopFencedError` or `ExecutionCancelFencedError`. `syncClusterLease`, `endClusterLease` and `mirroredLeaseOf` mirror a cluster's lease in one atomic upsert that keeps the marks and never lowers the token (`Behind` / `Retired`). The memory sweep (`deleteIdleThreads`, `@Memory({ ttl })`) empties an idle thread, leaving an owned one as a tombstone (`isSwept`) only its owner restarts; summaries name their `memory`.
- **`MongoConnection` destroys its sockets when the stop abandons it** (agbossjs/agboss#1432, #954): it
  implements the core's `OnAbandon`, called synchronously once when the stop's end passed with `onDestroy`
  still running; the client's sockets are dropped at once, never waiting on a server that went quiet.

### Fixed

- **A question role's pause is read back** (#746; #6) — the stored-pause check took every `ask` for
  an approval's tool call (`callId`, `tool`, `summary`), so a question asked by a flow step (#659)
  or an agent's tool (#712) failed its execution reading its own pause. A question's ask
  (`component.kind: "question"`) is kept as written (it must still be an object); an approval's
  still needs its tool call. The core's `pausedExecutionContract` has the case.
- **A pause record stores its kind and names its step** (#801; #14) — a record's `kind` (`approval`
  | `question`) is read as written, never told by its `component`, and `agent` is `step`. A record
  written before has no `kind`: it is read by the rule it was written under (a question role's
  component → `question`, every other pause → `approval`). The collections have no stored rewrite.
- **The close at an instance's stop ends against a quiet server** (#923; #37) — `MongoConnection`'s
  `onDestroy` gives up the driver's close after a 1 s grace on the `Clock` (a late failure is
  dropped), and so does the queue watch.
- **The child queue's change stream notices a connection that dies silently** (agbossjs/agboss#789)
  — a half-open TCP connection (a NAT or a load balancer that lost its state: no FIN, no RST) no
  longer stops the wake-ups of #777 with no sign; the driver alone saw it after about 40 s, past the
  sweep. The watch runs on a client of its own and pings it; when the answer does not come within
  `mongodbWatchLivenessSeconds` (default 10 s, at least 2:
  `MongoConnectionSettings.watchLivenessSeconds`) it logs `child-queue.watch-connection-lost` at
  `warn`, opens the stream on a new client and wakes the claimers once. Every timer is on the
  `Clock`. `MongoChildExecutionQueueRepository` takes the `Logger` as its fourth dependency.
- **A stored JSON text that is not JSON is refused by the ids of its row, never by its text** (agbossjs/agboss#906 D4, #934) — a paused run, a pause (its record and its closing), an answer-log entry and a kept history record are read back through the core's schemas, which check every field (0.1.0's names read too) and refuse a bad value with `StoredNamesUnreadableError`, naming the ids and the field. A text that is not JSON at all (cut off, empty, damaged) used to surface the parser's `SyntaxError`, whose message quotes the text (`startInput`, the caller's data): it is now an error naming what was stored and its row's ids (`threadId`, `runId`, `pauseId`, `executionId`), with neither the text nor the parser's message, no tenant and no cause. Fixes agbossjs/agboss#906.
- **A stop against a quiet MongoDB leaves no socket open** (agbossjs/agboss#954) — `MongoConnection.onDestroy`
  and the child queue's watch close the driver's topology of every client they made beside its `close()`,
  so the idle pooled connections and the monitors' sockets are destroyed, not left to the server that
  never answers. When calls are in flight at the stop (a stop that has used its time on them is given
  one turn of the loop for each hook) the sockets go at once; else after the close's grace (1 s), an
  orderly close on a healthy server ending sooner and telling it about its sessions. The driver's
  `close()` takes no `force` and waits for the server first. A connection attempt whose handshake the
  server never answered ends by the client's own `connectTimeoutMS`: the driver keeps no handle to it.
  An `execute()` the stop abandons settles with `ApplicationStoppingError` (`app.stopping`).
- **Every MongoDB store's single-command write reads an unknown outcome as one, by a whitelist** (agbossjs/mongodb#76, agbossjs/agboss#1017) — a pause, a fenced effect's sweep, an outbound call's sequence, a checkpoint, a record, the child queue, a rate limit, a tree key, a mesh request, the cost ledger, the audit log and the A2A stores. Only the server's error reply that proves nothing was applied (a duplicate key, a document validation failure, a write conflict, a refused form of the command) is known and rethrown as it is; every other error after the send (a transport error or timeout, a write concern error, `NotWritablePrimary`, an unrecognised code, an error with no code) is `StoreOutcomeUnknownError` (source `Transport`), as the lease store's was, so the holder hands the tree over instead of treating the write as "not written". A commit follows the same rule. `MongoConnection.db` gives the stores their collections through one seam (`classified-db.ts`), so a write added later cannot miss it; a write of a transaction is left to its commit, a read is never unknown, a bulk write is known only when every per-operation error is one of those replies and none succeeded.
- **The process exits promptly after the child queue's watch is closed on a silent network** (agbossjs/agboss#1027) — the watch's clients dropped as silent, and every reconnect the network swallowed, kept sockets and monitor timers for the driver's 30 s timeouts, retried, so a process stayed up 27–200 s after `close()` and `MongoConnection.onDestroy()`. The watch's client now gives up on a connection not up within half of `mongodbWatchLivenessSeconds`, waits at most the bound for a reply, checks the server every quarter of it and does not retry: nothing the watch opened keeps the process alive past twice the bound.
- **The child queue's change stream starts strictly after what the watch has seen** (agbossjs/agboss#1028) — a new stream began at the cluster time of its `ping`, which is inclusive, so it replayed the last write: a reopen woke the claimers twice, an open woke them for a child queued before it, and after an `invalidate` (the queue collection dropped or renamed) the watch reopened onto the same invalidate until some later write moved the cluster time on. The stream now starts one tick after the ping's time: a reopen wakes exactly once, as the PostgreSQL and Redis stores do, and an open wakes nobody for an earlier write. Fixes the flaky `queue-watch.test.ts` (the issue's AC4).
- **A settings object's `watchLivenessSeconds` is checked** (agbossjs/agboss#1029) — `new MongoConnection({ url, watchLivenessSeconds: 0 | 1 | -1 | 2.5 | NaN })` is refused with a `MongoSettingsError` naming the field (a whole number of at least 2), as `mongodbWatchLivenessSeconds` is in the environment; before, `0` made the watch fail later with a misleading message and `1` pinged every 0.5 s.
- **A change stream the child queue's watch dropped as dead no longer wakes it** (agbossjs/agboss#1051) — the stream marked lost was never closed: once connections went through again its driver resumed it, and its change handler woke the claimers for a child queued in the outage, on top of the catch-up wake after the reopen, so a reopen with no later write woke twice (at liveness bounds 2, 4 and 10 alike). The dropped stream and its client are now closed, and every stream's handlers ignore events unless their stream is the current one (a generation token): no wake comes from a superseded stream. Fixes agbossjs/agboss#1051.
- **The child queue's watch no longer leaves change-stream cursors on the server** (agbossjs/agboss#1088) — a watch's `close()` closed its stream and its client at the same time, and the client's one-connection pool shut before the stream's `killCursors` went out, so every close left an idle cursor until `cursorTimeoutMillis` (10 min). The stream is now closed first (bounded on the clock by the close grace plus the longest a `getMore` is held), then the client. A stream dropped as dead (the black-hole reopen) cannot tell the server anything, its one connection being the dead one: the watch reads the cursor id and namespace (nothing else) from the stream client's `aggregate` and `getMore` replies and kills a superseded stream's cursors by id (`killCursors`) over a short-lived client made for the kill (the stream's own connection carries the liveness ping), and closed after, bounded on the clock. A kill that fails, or gets no answer, is warned about once and not retried; a server that cannot be reached keeps the cursor until `cursorTimeoutMillis` ends it. Fixes agbossjs/agboss#1088.
- **The release changelog fold handles a BOM, lone-CR line endings and a failed run** (agbossjs/agboss#1118): a UTF-8 BOM before the version heading or CR-only line endings made `changelog-assemble` miss the section and write a second one (even for a released version); the file is now parsed as LF and written back in its own form, the written file is verified before it replaces CHANGELOG.md (a failed run leaves it byte-identical and keeps the fragments), a bullet with trailing spaces is not written twice, and the release checklist's static chain check also sees `a&&b` and `a &&\` and each block's first line.
- **A stored text that is not JSON fails with `StoredNamesUnreadableError`** (agbossjs/agboss#1121) — a paused run or a pause answer (and, on MongoDB, a pause, its closing and a history record) whose stored text was no JSON failed with a plain `Error` that had no `code`, while a record that failed the schema check was `StoredNamesUnreadableError` (`code: "stored.unreadable"`). Both are the coded error now, with the row's ids; its `cause` is a `SyntaxError` that keeps no stored text (the parser's own message quotes it).
- **`watchLivenessSeconds` has an upper limit** (agbossjs/agboss#1129) — a value above 3600 s (`MAX_WATCH_LIVENESS_SECONDS`) is refused with a `MongoSettingsError` naming the field, on the settings object and in the environment (`mongodbWatchLivenessSeconds`); before, 2147484 s overflowed Node's timer (2^31-1 ms), the watch failed at once and the instance silently fell back to the sweep. The connection also copies the settings object it is given: changing it after construction no longer bypasses the check.
- **More stored texts that are not JSON fail with `StoredNamesUnreadableError`** (agbossjs/agboss#1166,
  after #1121): an a2a task's status, a message's or a direct message's reply, an audit event, a fenced
  effect's result, an execution tree value, a mesh request's response and a pause the channel migration
  reads were parsed with a plain `JSON.parse`, so a corrupt document threw a `SyntaxError` with no
  `code` whose message quotes the stored text (agbossjs/agboss#906 D4-b). They are the coded error now
  (`code: "stored.unreadable"`, the record and its ids), its `cause` a `SyntaxError` that keeps no text.
- **The child queue's watch records a cursor id of any shape the driver delivers** (agbossjs/agboss#1169) — the watch read the cursor id of its change stream from the command events with `Long` methods, but the driver delivers an id of 53 bits or less as a `number` (`promoteLongs`, the default: about one stream in 500), and every id as a `bigint` with `useBigInt64=true` in `mongodbUrl`. The listener then threw inside the driver's `emit`, on the command's own path: the stream reopened in a loop, woke the queue for nothing and left a cursor on the server each time (until `cursorTimeoutMillis`, 10 min). A `Long`, a `number` and a `bigint` are now one `bigint`, and the kill by id sends it as an int64. The listener never throws, whatever the reply holds: a reply it cannot read is warned about once (the error's name, nothing of the reply). Fixes agbossjs/agboss#1169.
- **The stale-stream watch test no longer counts warnings against wall time** (agbossjs/agboss#1182):
  `queue-watch-stale-stream.test.ts` asserted exactly one warning in its settle window, but a slow
  runner can lose the new stream to a second liveness expiry, or answer the cursor kill late, and
  both warn legitimately. It now counts the wakes against the losses of the stream (one catch-up
  wake per reopen, none from a dropped stream). The watch itself is unchanged.
- **A driver without the internals of the bounded stop fails the start, not the stop** (agbossjs/agboss#1236) —
  the stop that leaves no socket open (#954) reaches the `mongodb` driver's non-public `client.topology` by name.
  `MongoConnection.onInit` now checks it once the client is connected (`topology.close`, `topology.s.servers`,
  each pool's `checkedOut`) and fails with `MongoDriverInternalsError` (`mongodb.driver-internals-missing`),
  which names the driver's version and the missing internal, when a driver release renamed or reshaped one:
  the stop is never left silently off. The `mongodb` dependency is held to the exact version the stop was
  tested with (`7.9.0`, no range), so an install, `install:packed` included, takes no other, and a test loads
  the installed driver and asserts the internals and the pin: a driver bump fails CI.
- **A reclaim under an Immediate pause inherits the fence, and a checkpoint's config keeps its tree** (agbossjs/agboss#1341c, #1321d):
  `reclaim` raises `fencedThroughToken` to the reclaimed token while the tree is paused `Immediate` from outside, so the
  root's write on the reclaimed token is refused like any other (the core's lease and fenced-effect contract cases);
  `MongoCheckpointSaver.put` gives back a config that names the tree's root when the thread is not its own root, so
  `deleteThread(root)` finds every checkpoint and write of the tree. No migration.
- **A queue watch's `close()` leaves no change-stream cursor on the server when its own `killCursors` cannot go out in time** (agbossjs/agboss#1345) — on a loaded server the stream's close missed its bound, the client's sockets were dropped with the `killCursors` still queued, and the cursor stayed until `cursorTimeoutMillis` (10 min). The close now first waits, within the liveness bound, for a stream's `aggregate` still in flight to be answered, as its reply is the only place the cursor's id is told, and then kills the stream's cursors by id over a short-lived client whatever the stream's own close did. A cursor whose `aggregate` gets no answer within the bound is left to the server's cursor timeout (no socket outlives the stop). Fixes agbossjs/agboss#1345.
