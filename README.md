# @agboss/mongodb

MongoDB stores for [AGBoss](https://github.com/agbossjs/agboss) — HarnessDSL, a typed language for agent
harnesses, embedded in TypeScript and compiled to LangGraph: every store contract of the core on one
MongoDB replica set, so several application instances share execution trees and keep the core's
guarantees under failure.

**Version 0.1.3 · Released 2026-12-17 · Maintained by [Pavel Ravvich](https://github.com/PavelRavvich)** · [What changed in 0.1.3](https://github.com/agbossjs/mongodb/blob/main/CHANGELOG.md)

## What does @agboss/mongodb do?

`@agboss/mongodb` is what makes AGBoss's guarantees under failure hold across instances on a real
MongoDB database. Several application instances — each its own process, no shared disk — share
execution trees on one **replica set**, with the same store contracts as
[`@agboss/postgres`](https://github.com/agbossjs/postgres):

- a pod that dies mid-run is taken over by another from its last checkpoint;
- a zombie that wakes up can no longer write: every fenced write carries its lease's token;
- a charge, a booking or a mail is made once per key;
- a call that leaves the system is recorded before it is sent and reconciled, never sent again blindly;
- budgets, rate limits, history and mesh deduplication are shared by every pod.

Each store passes the core's `storeConformance` (the interleaving explorer included) and the fault suite
against a real replica set ([tests](#how-do-i-run-the-agbossmongodb-tests)).

## How do I install @agboss/mongodb?

`@agboss/mongodb` installs from npm beside `@agboss/core`, its one peer dependency. Version 0.1.3 asks
for `@agboss/core` `^0.1.3` and Node.js 22.16 or newer, and depends on the official `mongodb` driver
(7.x) and `zod`, as its [`package.json`](https://github.com/agbossjs/mongodb/blob/main/package.json)
declares. It names no `@langchain/*` package: the checkpoint saver builds on the saver contract that
`@agboss/core/stores` re-exports (agbossjs/agboss#1553).

```sh
npm install @agboss/core @agboss/mongodb
```

## How do I declare a MongoDB database in an application?

An application on `@agboss/mongodb` declares its database with `@DatabaseStorage` and the driver
`MongoDriver` (agbossjs/agboss#1321). The driver provides `MongoConnection` and every store of the
package on the instance's one client; the URL is a `secret(…)`, read once at start and never printed.

<!-- snippet-context
declare class DeskWorkflow {}
-->

```ts
import { Application, DatabaseStorage, secret } from "@agboss/core";
import { hours } from "@agboss/core/units";
import { MongoDriver } from "@agboss/mongodb";

@DatabaseStorage({
  name: "desk-database",
  description: "The desk's MongoDB replica set",
  driver: MongoDriver({ url: secret("MONGODB_URL") }), // every store below, on one client
  auditLogTtl: hours(24),
  ledgerEntriesTtl: hours(24),
})
export class DeskDatabase {}

@Application({
  name: "desk",
  version: "1.0.0",
  storage: DeskDatabase,
  workflows: [DeskWorkflow],
})
export class DeskApplication {}
```

- A store class listed in `@Application({ providers })` beside a `storage` is
  `[storage.providers-conflict]`: choose stores through the driver, never in the list.
- A `@ClusterStorage` (Redis's, for example) takes the coordination stores' place — the leases, the
  child queue, the rate limits. The lease store stays the application's durable one: the cluster's
  leases keep their execution ids and their marks in it, mirrored into the lease document, which is
  the authority (`syncClusterLease`, `endClusterLease`, `mirroredLeaseOf`).
- `MONGODB_STORES` lists every store; `MONGODB_DURABLE_STORES` the same without the coordination stores
  and the two that check the lease in their own transaction, the fenced effects and the outbound calls
  ([`src/stores/bundles.ts`](https://github.com/agbossjs/mongodb/blob/main/src/stores/bundles.ts)).

## Which stores does @agboss/mongodb provide?

`@agboss/mongodb` 0.1.3 implements every store contract of the core. Each row names how the store stays
atomic on MongoDB and the collections it owns
([`src/connection/collections.ts`](https://github.com/agbossjs/mongodb/blob/main/src/connection/collections.ts)
lists them all):

| Store                                | How it is atomic                                                                                                                                                                                      | Collections                                                                                                                                                              |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `MongoExecutionLeaseRepository`      | one conditional single-document command per lease operation, timed by the server's `$$NOW`; a tree's marks on its fence document (below)                                                              | `agboss_execution_leases`, `agboss_execution_ids`, `agboss_tree_fences`, `agboss_erasure_jobs`, `agboss_erasure_blocks`, `agboss_thread_owners`, `agboss_actor_rewrites` |
| `MongoFencedEffectRepository`        | **a transaction**: the lease locked by a write, the mark, the key's lock, the result, the work                                                                                                        | `agboss_fenced_effect_marks`, `…_results`, `agboss_fenced_key_locks`                                                                                                     |
| `MongoOutboundCallRepository`        | **a transaction** per fenced method: the lease and mark, then one compare-and-set                                                                                                                     | `agboss_outbound_calls`                                                                                                                                                  |
| `MongoExecutionAuditLogRepository`   | one insert (an append), ordered by a sequence                                                                                                                                                         | `agboss_execution_lease_events`                                                                                                                                          |
| `MongoExecutionRecordRepository`     | one command per write; `completeIfStatus` a compare-and-set                                                                                                                                           | `agboss_threads`, `agboss_execution_records`, `…_summaries`, `agboss_pause_answers`, the builds and snapshots (`agboss_builds`, `agboss_snapshots`, …)                   |
| `MongoExecutionTreeRepository`       | an upsert with `$setOnInsert`                                                                                                                                                                         | `agboss_execution_tree_keys`                                                                                                                                             |
| `MongoPausedExecutionRepository`     | every move of a pending pause a compare-and-set (its deadline in the filter) in a transaction with its notices; a mailbox move one conditional command                                                | `agboss_paused_executions`, `agboss_pauses`, `agboss_pause_notices`                                                                                                      |
| `MongoChildExecutionQueueRepository` | a claim is one `findOneAndUpdate`; a save one upsert                                                                                                                                                  | `agboss_child_execution_queue`                                                                                                                                           |
| `MongoCheckpointSaver`               | a transaction per checkpoint (the tree's erasure checked, one replace); a task's writes in one transaction                                                                                            | `agboss_checkpoints`, `agboss_checkpoint_writes`                                                                                                                         |
| `MongoCostLedgerRepository`          | **a transaction** of `$inc`s: every counter of a save, or none; the entries' pruning mark read in it, a prune raising it and deleting in one transaction (agbossjs/agboss#771)                        | `agboss_cost_counters`, `agboss_cost_max_spend`, `agboss_cost_entries`                                                                                                   |
| `MongoExecutionHistoryRepository`    | a save one pipeline update in a transaction with the tree's erasure check; `appendFeedback` and `markAnomaly` one conditional `$push` each; a compaction a compare-and-set on the document's revision | `agboss_execution_history`                                                                                                                                               |
| `MongoRateLimitRepository`           | one conditional command on the key's single document (slots, windows, pauses)                                                                                                                         | `agboss_rate_limit_slots`, `…_windows`, `…_pauses`                                                                                                                       |
| `MongoMeshRequestRepository`         | an upsert with `$setOnInsert`                                                                                                                                                                         | `agboss_mesh_requests`                                                                                                                                                   |
| `MongoA2ATaskRepository`             | **a transaction** to accept a message with its task (agbossjs/agboss#824); a status a compare-and-set on its version                                                                                  | `agboss_a2a_tasks`, `agboss_a2a_messages`                                                                                                                                |
| `MongoA2ADirectMessageRepository`    | **a transaction** to accept a message with its id's claim among the tasks' messages (agbossjs/agboss#860); a reply, a takeover, a removal each a compare-and-set on its attempt                       | `agboss_a2a_direct_messages`, `agboss_a2a_messages`                                                                                                                      |

### How does @agboss/mongodb share A2A tasks and direct replies?

`@agboss/mongodb` keeps the A2A tasks and direct replies an application serves on the replica set, so
every pod answers a message the same way and a resent message never starts a second execution:

- **Tasks** (agbossjs/agboss#824): `MongoA2ATaskRepository` makes the same `messageId` sent to two pods at
  once start one execution, and both answer the same task; `GetTask` and `ListTasks` read any pod's
  tasks. Without a shared task store the application does not assemble (`[a2a.task-store-not-shared]`).
- **Direct replies** (agbossjs/agboss#860): a skill exposed with `reply: A2AReply.Message` answers with a
  `Message`, no task. `MongoA2ADirectMessageRepository` keeps its reply until it expires: a resend to any
  pod gets the same reply, a concurrent one waits for it, the skill runs once. Each message's id is
  claimed in `agboss_a2a_messages` as a claim of no task (`taskId` `""`), in the same transaction, so a
  task message and a direct message never share an id (`[a2a.message-store-not-shared]` without it).

### How does a fenced effect write its business documents on MongoDB?

`@agboss/mongodb`'s lease, fenced-effect and outbound-call stores declare
`static store = { backend: "mongodb" }` (agbossjs/agboss#526, #825): one transactional backend. A
component injects the application's `Idempotency` (agbossjs/agboss#1317), never the store's class.
`runOnce`'s `execute` is handed no transaction: a repository writes through the connection's
`requireTransaction()` — this transaction, `{ session, db }`, rolled back with the effect on any uncaught
error — and writes its business documents **with the session**. A write without it is outside the
guarantee:

<!-- snippet-context
import { Idempotency } from "@agboss/core";
import { hours } from "@agboss/core/units";
import type { MongoConnection } from "@agboss/mongodb";
declare const idempotency: Idempotency;
declare const connection: MongoConnection;
declare const orderId: string;
declare const amount: number;
-->

```ts
await idempotency.runOnce({
  name: "charge",
  ttl: hours(24),
  execute: async () => {
    const { db, session } = connection.requireTransaction();
    await db.collection("charges").insertOne({ orderId, amount }, { session });
    return { receipt: orderId };
  },
});
```

`requireMongoTransaction()` gives the same transaction to a repository that holds no connection of its
own. Every result, every scope's mark and every business key's lock carries the `expiresAt` its `ttl`
set (a scope's mark keeps the latest of its keys); the recovery sweep's `deleteExpired(now)` removes
what is due.

### Where does @agboss/mongodb keep a tree's marks?

`@agboss/mongodb` keeps a tree's marks on its own document in `agboss_tree_fences`
(agbossjs/agboss#1336, ADR-0037), which no lease operation writes: the cancel (`cancelRequestedAt`),
the stop (`stopRequestedAt`, `stopMode`), the external pause (`isExternallyPaused`,
`externalPauseReason`, `externalPauseMode`), the fence an `Immediate` pause raises
(`fencedThroughToken`), the framework's hold, an operator's pending directive (`pendingSteer`) and the
irreversible `erasedAt` ([`src/stores/tree-fence.ts`](https://github.com/agbossjs/mongodb/blob/main/src/stores/tree-fence.ts)).

- Each mark is ONE update the server runs on the document as it is, monotone in the update itself: a
  stop's and a pause's mode only escalate, the fence only rises (`$max`) and is never cleared, the cancel
  is never unset, the first request's time is kept.
- A mark that carries a thread's status entry writes both in one transaction
  (`agboss_thread_status_transitions`).
- A mark on an erased tree is refused with `ExecutionError.Erased` and writes nothing
  (agbossjs/agboss#1604).
- The fenced stores read the marks of the tree's ROOT, for a child's key too
  (`ExecutionError.CancelFenced`, and the pause and stop refusals).

## Which options does MongoDriver take?

`MongoDriver` of `@agboss/mongodb` reads every connection setting from the application's
`@DatabaseStorage` and nowhere else: no environment field (agbossjs/agboss#1324). A script or a test
builds a connection from a settings object instead: `new MongoConnection({ url, database?, … })`
([`src/connection/settings.ts`](https://github.com/agbossjs/mongodb/blob/main/src/connection/settings.ts)).

```ts
import { secret } from "@agboss/core";
import { SchemaSetup } from "@agboss/core/stores";
import { sec } from "@agboss/core/units";
import { MongoDriver, MongoTransactionReadConcern } from "@agboss/mongodb";

export const driver = MongoDriver({
  url: secret("MONGODB_URL"), // mongodb://h1,h2,h3/<database>?replicaSet=rs0, read once at start, never printed
  database: "desk", // or env("MONGODB_DATABASE"), read once at start; default: the URL's database, else "agboss"
  transactionReadConcern: MongoTransactionReadConcern.Snapshot, // Snapshot (default) or Majority
  schemaSetup: SchemaSetup.Check, // SchemaSetup.Check (default) or SchemaSetup.MigrateOnStart
  timeouts: { watchLiveness: sec(10) }, // the longest a silently dead change stream goes unnoticed: 10 s (default), 2 to 3600 s, rounded to whole seconds
});
```

- `timeouts` takes `watchLiveness` only: PostgreSQL's `commandTimeout` and `idleInTransactionTimeout`
  are refused with `MongoSettingsError`, never ignored — MongoDB bounds a transaction by the server's
  `transactionLifetimeLimitSeconds`.
- `MongoConnection` holds one `MongoClient` per application instance. At start (`onInit`) it requires a
  replica set or a sharded cluster (`requireSupportedTopology()`; `topology()` only reports it), then
  checks the schema. A failed start closes the client; the next `onInit` tries again.

## How is the @agboss/mongodb schema migrated?

`@agboss/mongodb` keeps a versioned schema — the stores' collections (with the **simple collation**),
their indexes and the ledger's pruning mark — recorded in `agboss_schema` (`{ _id: "agboss", version }`,
agbossjs/agboss#891) and migrated explicitly, like `@agboss/postgres`'s. Version 1 is the 0.1.2 baseline;
version 2, 0.1.3's, adds the index `by_pause_id` of `agboss_pauses` (agbossjs/agboss#1520)
([`src/connection/schema-version.ts`](https://github.com/agbossjs/mongodb/blob/main/src/connection/schema-version.ts)).

```sh
npx agboss-mongodb migrate [--database <name>] [--allow-live-leases]   # with MONGODB_URL set in the environment (a Secret in the Job); the database: --database, else MONGODB_DATABASE, else the URL's, else agboss
# applied 0001_baseline_0_1_2 (agboss)
# applied 0002_pauses_by_pause_id (agboss) — a second run: nothing to apply: agboss is at version 2
```

- From a script: `migrateMongodb({ url, database?, allowLiveLeases?, signal? })`; in an application,
  `agboss migrate db` runs it on the driver's settings.
- `--url <url>` works too, but puts the URL — its credentials — in the process list and shell history:
  prefer `MONGODB_URL`. No output or error of the command prints the URL.
- Idempotent: concurrent runs end in one schema, a run after them applies nothing. Exit code 0 when
  current, 1 when the run failed, 2 for a wrong command line
  ([`src/cli.ts`](https://github.com/agbossjs/mongodb/blob/main/src/cli.ts)).

### How do I upgrade @agboss/mongodb from 0.1.2 to 0.1.3?

Upgrading `@agboss/mongodb` to 0.1.3 changes the schema (version 2), so it is: **stop every instance of
0.1.2, run `migrate`, start 0.1.3** (agbossjs/agboss#1104, ADR-0034). There is no rolling upgrade across a
schema change in 0.1.x: an old instance that keeps running after the migration writes documents the new
schema's guarantees do not cover. A pre-upgrade hook that runs the Job while the old pods serve (a Helm
`pre-upgrade`, an Argo CD `PreSync`) is right only for an upgrade that changes no schema — `migrate`
printing `nothing to apply`. A 0.1.1 database is refused with `MongoSchemaIncompatibleError`
(`mongodb.schema-incompatible`): 0.1.2 started from a clean baseline, so start on an empty database.

### Why does migrate refuse while an execution lease is live?

`@agboss/mongodb`'s `migrate` refuses while an execution lease is live, because a live lease means an
old instance is still running work, and a schema step that is not online-safe breaks it. With such a step
pending on an already migrated database, a lease
that is not released, finished or superseded and expires after the **server's** clock (`$$NOW`) stops
the run: nothing is applied and `MongoLiveLeasesError` (`mongodb.live-leases`: `count`, up to 5 sorted
`holders`) is thrown, exit code 1
([`src/connection/live-leases.ts`](https://github.com/agbossjs/mongodb/blob/main/src/connection/live-leases.ts)).

- When every pending step is online-safe (`agboss db status` shows it), the leases are not looked at: run
  `migrate` beside the running instances, then roll them forward without delay. An old instance keeps
  running on the new schema, but one that restarts refuses it (`MongoSchemaTooNewError`).
- Stop the old instances, let their leases lapse and run again — or pass `--allow-live-leases` /
  `allowLiveLeases: true` when you know none runs.
- A database already at this version stays a no-op with exit 0, whatever is live.
- **The blind spot:** an idle old instance holds no lease, so the guard does not see it — stopping every
  old instance is still on you. As a backstop, a channel-filtered page of pauses gives a pause with no
  `channel` (written by an old instance after the migration) its channel from its record before it reads.

### What does an application's start do with the schema?

An application's start on `@agboss/mongodb` checks the schema and creates nothing
(`SchemaSetup.Check`, the default; `SchemaSetup` is the core's, shared with `@agboss/postgres`), so its
pods need no right to change the schema:

- a database never migrated, an older one, or one a stores' collection was dropped from is
  `MongoSchemaMissingError` (`applied`, `expected`, `collections`);
- one a newer `@agboss/mongodb` migrated is `MongoSchemaTooNewError`: deploy that version, migrations are
  not rolled back;
- `schemaSetup: SchemaSetup.MigrateOnStart` migrates first, held to `migrate`'s rule (agbossjs/agboss#1104,
  #1260): with a step pending that is not online-safe, the start waits for live leases to lapse — twice the longest time a
  live lease has left, at least one minute, at most ten, polled each second on the application's
  `Clock` ([`live-leases.ts`](https://github.com/agbossjs/mongodb/blob/main/src/connection/live-leases.ts)) — and fails with `MongoLiveLeasesError`
  if one is still live;
- a connection built without a `Clock` (a script: `new MongoConnection({ url })`) cannot wait and
  refuses at once, as `migrate` does; `allowLiveLeases: true` in its settings migrates over live leases.

Nothing pending, no look: a normal restart and a first start on an empty database are unaffected.

## Which MongoDB settings does @agboss/mongodb require?

`@agboss/mongodb` refuses to start on anything weaker than the settings below, each with a named error,
each tested ([`src/connection/concerns.ts`](https://github.com/agbossjs/mongodb/blob/main/src/connection/concerns.ts)).
A weaker option in the URL is refused, never silently overridden:

| Setting                | Required                                                            | Otherwise                                                                |
| ---------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Deployment             | a replica set (one node for development) or a sharded cluster       | `MongoDeploymentError` (`mongodb.deployment-unsupported`)                |
| Write concern          | `w=majority`, `journal=true` (set by the connection)                | `MongoDurabilityError` for `w=1`, `w=0`, `w=<n>`, a tag, `journal=false` |
| Read concern           | `majority` outside transactions; `snapshot` (or `majority`) in them | `MongoDurabilityError` for `local`, `available`                          |
| Read preference        | `primary`                                                           | `MongoDurabilityError`                                                   |
| Retryable writes       | on (the driver's default; set by the connection)                    | `MongoDurabilityError` for `retryWrites=false`                           |
| The stores' collations | simple (binary): `Zoë-17`, `Zoe-17` and `zoe-17` are three keys     | `MongoCollationNotSimpleError` naming the collection                     |

Why: a write acknowledged by fewer than a majority is rolled back when the primary fails over — an
epoch could go back and two workers would own one tree, as
[`tests/integration/failover.test.ts`](https://github.com/agbossjs/mongodb/blob/main/tests/integration/failover.test.ts)
shows; a read below `majority`, or from a secondary, can see a write that is later rolled back.

### What is the cost ledger's pruning mark in @agboss/mongodb?

`@agboss/mongodb`'s cost ledger keeps a pruning mark (agbossjs/agboss#771, #798): the document
`"\u0000pruned-before"` of `agboss_cost_entries`, made with the collection in one transaction. Keep it
when you prune or empty that collection by hand:

- without it, or with a `prunedBefore` that is no date, every save and prune fails closed with
  `MongoLedgerMarkMissingError` (`mongodb.ledger-mark-missing`) — nothing counted, nothing deleted — and a
  restart does not seed it again;
- the error's message is the remedy: put it back with a mark no lower than any prune's cutoff — now
  minus the `ledgerEntriesTtl` of the application's `@DatabaseStorage`, the ledger's retention (beside a
  storage, `@Application({ retention: { costLedgerEntries } })` is `[storage.retention-conflict]`);
- **dropping** `agboss_cost_entries` loses its entries with the mark (agbossjs/agboss#832). When a start
  makes the collection again while `agboss_cost_counters` still holds spend, it writes no mark but
  records the time it was made again (`recreatedAt`); every save and prune then fails closed the same
  way, and the message names that time as the mark to put back. Only a database with no
  counters starts at the epoch, "never pruned".

### What must the MongoDB deployment itself give @agboss/mongodb?

`@agboss/mongodb` relies on the deployment for time and transactions. The lease figures below are the
core's ([`lease-fence.ts`](https://github.com/agbossjs/agboss/blob/v0.1.3/packages/agboss/src/app/lease-fence.ts):
a 30 s lease renewed every quarter, each renewal bounded at 5 s, a 1 s safety margin):

- **Time.** A lease's expiry is decided by the server's `$$NOW` inside each command (agbossjs/agboss#533),
  never by a pod's clock. After a failover the new primary's clock decides: keep the members' clocks
  synchronized (NTP), well inside the holder's 1 s safety margin.
- **Transactions.** A fenced effect's work runs inside one, bounded by the server's
  [`transactionLifetimeLimitSeconds`](https://www.mongodb.com/docs/manual/reference/parameters/#mongodb-parameter-param.transactionLifetimeLimitSeconds)
  (60 s by default): keep it short — store a receipt, not a document.
- **Sharded clusters** are accepted by the start check; the tests and the fault suite run on a replica
  set only. Keep `MongoTransactionReadConcern.Snapshot`, the default, on one: with `Majority` each shard
  has a snapshot of its own, so two instances that write under different secrets while an
  `idempotencySecret` is replaced can both record one business key (agbossjs/agboss#1628).

#### What happens when a fenced work runs long?

A long fenced work in `@agboss/mongodb` can cost the tree its lease (agbossjs/agboss#1334). A fenced
effect's transaction writes the tree's lease document (a child's, its root's), so a root's renewal sent
while a fenced `work` is open waits for it. The core bounds such a renewal at 5 s as an ordinary store
error, and the holder survives two failed ticks in a row. A `work` that blocks the renewals for about
three ticks (roughly 20 s or more) costs the tree its lease: the holder stops at its fence and the tree
is recovered after the lease lapses. Safety holds, every fence stands; what is lost is liveness. Do the
slow part of a step outside the work.

#### What happens when a pod is killed mid-transaction?

A pod killed mid-transaction (`kill -9`, an OOM kill, a lost node; agbossjs/agboss#1103) leaves its
transaction open on the server, and the documents it wrote stay locked: another instance's change of the
same pause, lease or key conflicts and is retried until the server aborts the orphaned transaction,
after `transactionLifetimeLimitSeconds`. `@agboss/mongodb` loses nothing and shows nothing half-written,
because the dead pod's transaction never committed. There is nothing to clean up by hand, and no reason
to raise the limit to avoid it.

### What does the tree's fence document serialize?

In `@agboss/mongodb` every fenced write of a tree writes its fence document first — a fenced effect, an
outbound call, a pause open, a checkpoint `put` and `putWrites`, a history save, a queued child, a tree
key — so a mark and a write are ordered by that one document (agbossjs/agboss#1336, #1471). Of an
erasure's `erasedAt` and a write, the one that commits second conflicts and runs again on a snapshot
that holds the other, never both.

The price is contention: two writes of ONE tree (a parallel branch's two checkpoints, two children's
fenced effects) serialize on the document, and MongoDB answers the loser with a `WriteConflict` the store
retries, bounded, inside the write's own transaction. Trees do not contend with each other, and a root's
lease renewal does not write this document.

### How does @agboss/mongodb erase a tenant's, an owner's or a thread's data?

`@agboss/mongodb` erases by the stores' data maps (`eraseData`): every store class declares a
`static dataMap` over its own collections, and the erasure deletes what a scope's keys select
(agbossjs/agboss#1469, #1470, #1471):

- a notice of a pause (`agboss_pause_notices`) and a message of an A2A task (`agboss_a2a_messages`) go
  with the pauses and tasks the scope selects, by `(tenantId, pauseId)` and `(tenantId, taskId)`, in one
  transaction per batch of parents — children first, so a crash leaves none without a way to be found;
- `agboss_mesh_requests` is selected by the tenant only: an owner's or a thread's erasure reports it in
  `notSelected`;
- the anonymised actors' rewrites (`agboss_actor_rewrites`) are deleted on a tenant erasure only;
- the idle-thread sweep (`deleteIdleThreads`) pages by the keyset `(lastActiveAt, tenantId, threadId)`
  from where its last look stopped, so threads it kept never hide the idle ones behind them;
- an owner's erasure selects its threads by the records of `agboss_thread_owners` (a claim of an
  execution id records the thread's owner once and refuses another owner's thread,
  `ThreadOwnerMismatch`); they are deleted last, when the job finishes.

### How does @agboss/mongodb anonymise an actor?

`@agboss/mongodb` anonymises an actor (`anonymiseActor` of the pause, history and record stores) through
the `actorIds` field of every document that names one, under a multikey index (`by_actor`):

- the rewrite is recorded in `agboss_actor_rewrites` first; then each document that names the id is
  rewritten in a transaction of its own;
- a write that still names an anonymised actor is rewritten to the pseudonym in its own transaction,
  from the rewrites read in the same snapshot;
- a guarded write and an anonymisation of the same actor meet on one marker document
  (`agboss_actor_markers`: each tenant's actor ids are spread over 64 buckets by the first byte of
  their SHA-256, one marker document per tenant and bucket,
  [`actor-guard.ts`](https://github.com/agbossjs/mongodb/blob/main/src/stores/actors/actor-guard.ts)), so a
  write that began before the rewrite conflicts and runs again on a snapshot that holds it — no raw id
  slips through. The price is a retried write conflict between writes naming actors that share a bucket.

## How does @agboss/mongodb behave per operation?

`@agboss/mongodb` makes every operation safe on MongoDB by writing where it must lock (a fence check is a
write), reading every failed write as unknown unless the server proves it was not applied, and
retrying only what the driver and the server can retry exactly once. The sections below give each rule
— fence checks, unknown outcomes, retries, the queue's wake-ups, dead connections, text — with the file
it comes from.

### How does @agboss/mongodb check a fence?

`@agboss/mongodb` makes every fence check a **write**, because a read in a MongoDB transaction does not
lock. The lease document is touched first (`checkedAt`, the server's time of the check, and a counter,
so the update is never a no-op), then read. A take, a renewal or a close of that lease committed after
the transaction's snapshot makes the touch conflict; one not yet made waits for the transaction. A
business key (#508) is locked the same way (`agboss_fenced_key_locks`), **before** the work runs,
because no lease serializes two executions on one key.

- **An attempt's times are the server's** (agbossjs/agboss#658): `saveIfAbsent` writes the first
  attempt's `attemptStartedAt` and `firstAttemptStartedAt`, `markPending` each next `attemptStartedAt`,
  and every `findByKey` answers with `readAt` — all the `checkedAt` the fence wrote (`$$NOW`). So
  `lookup.attemptStartedAt`, `lookup.keyAge` and a `NotSentTrust.KeyReplay`'s `keyRetention` mean the same
  on every pod and after a takeover.
- **One instance's calls on one lease or business key** run in the order they were made: MongoDB's
  transactions take no lock they wait on, so the instance queues them itself — as PostgreSQL's row locks
  do.
- **Order.** What is read "in the order appended" (records, the audit log, outbound calls, pauses,
  pending writes) is ordered by a sequence document's `$inc`, never by a client clock or an `ObjectId`
  (agbossjs/agboss#661, #682).

### What does @agboss/mongodb do with a write whose outcome is unknown?

`@agboss/mongodb` reads a failed write by whitelist (agbossjs/agboss#1017,
[`src/connection/outcome.ts`](https://github.com/agbossjs/mongodb/blob/main/src/connection/outcome.ts)):
every single-command write outside a transaction, and every transaction's commit. Only an error that
proves the write was not applied is rethrown as it is; every other one is `StoreError.OutcomeUnknown`
(source `Transport`), and under a lease the holder hands the tree over. A write inside a transaction is
left to its commit. The client's `socketTimeoutMS` is forced to 300 s
([`concerns.ts`](https://github.com/agbossjs/mongodb/blob/main/src/connection/concerns.ts)).

- Known server codes: 2, 9, 14 and 40 (refusals of a command's form), for every write; and 112, 121,
  11000, 11001 and 12582 (a write conflict, a validation failure, duplicate keys), for a write of one
  document.
- `updateMany` and `deleteMany` know only 2, 9, 14 and 40: outside a transaction such a write is not
  atomic, the documents before the failing one stay written.
- A bulk write is known only when every per-operation error is a known code, none of its operations was
  applied, and it met no write concern error.
- Unknown: every commit error, a transport error or timeout, a pool or selection error, a write concern
  error, `NotWritablePrimary` and every other code, an error with no code. A read is never classified.

### How does @agboss/mongodb retry transactions and writes?

`@agboss/mongodb` runs every transaction through the driver's `withTransaction`
(`MongoConnection.inTransaction`,
[`mongodb-connection.ts`](https://github.com/agbossjs/mongodb/blob/main/src/connection/mongodb-connection.ts)),
and relies on the server to retry a single-document write whose reply was lost. What each case does,
and what it means for a fenced effect's work:

- a `TransientTransactionError` (a write conflict, a step-down before the commit) aborts the attempt —
  none of its writes is ever seen — and runs it again from the start, until 120 s have passed: a fenced
  effect's work can run more than once per call and must do nothing outside its session;
- a commit whose reply was lost is sent once more by the driver — the same transaction, which the server
  commits once; a commit that still fails rejects at once with `StoreError.OutcomeUnknown`, and the work
  is never run again for it;
- a single-document write (`acquire`, `renew`, `claimExecutionId`, …) is a retryable write: one whose
  reply was lost is retried once, and the server answers the first outcome — no epoch counted twice, no
  id told `false` for its own insert (tested with the server's fail points).

### How does a child queued on one instance wake the others?

`@agboss/mongodb`'s child queue wakes every instance's claimers through `watchQueued`, a change stream on
`agboss_child_execution_queue` (agbossjs/agboss#777): each document that becomes `queued` (inserted, or a
resume's or a lost claim's requeue) wakes them, so an idle pod claims at once instead of at its next
sweep. A lost wake-up costs at most a sweep — the child stays queued.

- One stream per instance, on a client of its own with one connection; on an empty queue it holds one
  `getMore` per quarter of the liveness bound (`maxAwaitTimeMS`, 2.5 s by default) and sends one `ping`
  per half of it (5 s).
- It starts one tick past the cluster time of a `ping` sent before it opens, so a child queued once the
  watch is open is not missed (agbossjs/agboss#1028).
- The driver resumes it after a resumable error; one the server ends (an `invalidate`) is opened again
  after a pause of 1 s, doubling up to 30 s
  ([`queue-changes.ts`](https://github.com/agbossjs/mongodb/blob/main/src/stores/queue-changes.ts)), and
  wakes the claimers exactly once.

### How does @agboss/mongodb notice a connection that dies silently?

`@agboss/mongodb` notices a half-open connection of the queue's watch — no FIN, no RST, behind a NAT or a
load balancer — within the liveness bound: `MongoDriver({ timeouts: { watchLiveness } })`, 10 s by
default, 2 to 3600 s, rounded to whole seconds ([`settings.ts`](https://github.com/agbossjs/mongodb/blob/main/src/connection/settings.ts);
agbossjs/agboss#789). The driver alone takes about 40 s to see such a connection
([the test](https://github.com/agbossjs/mongodb/blob/main/tests/stores/queue-watch-silent-death.test.ts)).

- The watch pings the server every half of the bound over its one connection, so an answered ping proves
  the connection the stream listens on; the answer is due within the other half.
- A client that does not answer is dropped, `child-queue.watch-connection-lost` is logged at `warn`, and
  the stream is opened on a new client after 1 s, waking the claimers once.
- After `close()` and `MongoConnection.onDestroy()` nothing the watch opened keeps the process alive past
  twice the bound (agbossjs/agboss#1027); `close()` returns only after every cursor it knows of is killed
  on the server (agbossjs/agboss#1345).

### How does @agboss/mongodb store text and keys?

`@agboss/mongodb` keeps every text as given — BSON stores U+0000 too. A composite key is the JSON array
of its parts, so a separator inside a tenant id cannot join two keys, and a lone surrogate (which the
driver would write as U+FFFD) is escaped in it
([`src/stores/keys.ts`](https://github.com/agbossjs/mongodb/blob/main/src/stores/keys.ts)).

## How does @agboss/mongodb keep pauses?

`MongoPausedExecutionRepository` of `@agboss/mongodb` keeps one document per pause
(agbossjs/agboss#1307): the record as JSON text (`record`: the chain of custody, the question,
`firstAskedAt`, `maxExpiresAt`, `escalationLimits`) and, beside it, the fields the scans and listings
read — `status`, `isSent`, the deadline (`expiresAt`, `remindAt`, `expiryBound`, BSON Dates; `null` when
none), `target`, and the listing fields `assignees`, `externalRef` and `channel` (absent when none).

- **A change is one transaction over the pause as it was read**: the core's rule decides, and one
  conditional write records it — its filter holds the deadline and, for a deadline change, the deadline
  the caller read — with the notices appended in the same transaction. Of two racing changes exactly one
  applies.
- **`seen`.** `decide…` (required), `resolve…` (optional), `reassign…` and `changeTimeout…` apply only
  while the pause is still the one the caller read and was permitted over (`seenOf`: trail length,
  assignees, deadline, `isSent`), compared with the core's `isSeenAs`.
- **Limits are the record's own**: the counts (`escalationLimits.maxExtensions`, `maxReassignments`) and
  the cap (`maxExpiresAt`) come from the record read in the transaction, never from the change or from
  configuration; a move to another target narrows them with the core's `narrowedLimits`.
- **Times are `Date`s**, compared by instant; in the record JSON each is the canonical `toISOString()`
  text, read back in that one spelling only (any other is `StoreError.UnreadableRecord`, naming the
  field).

### Which pause fields must be BSON Dates?

`@agboss/mongodb` writes every time a pause query reads as a BSON Date — `expiresAt`, `remindAt`,
`resolvedAt` and a replacement's `askedAt` of a pause, `headWrittenAt`, `nextAttemptAt`, `claimedUntil`
and every notice's `writtenAt` of a mailbox, the answer log's `askedAt` — because BSON orders by type and
a text among them would never match a `$lte: Date`. A document read directly with a text in one of them
is refused (`StoreError.UnreadableRecord` naming the field, never the value). An Invalid `Date` handed to
any write or scan is refused first, nothing written.

### How are pauses listed and polled?

`@agboss/mongodb` lists pauses by keyset over indexed fields, never by an offset, and moves a channel's
poll of a pause only by compare-and-set on the claim's token, so two instances never poll one pause at
once:

- `findPageByTenantId` and `findPageOfAllTenants` filter `statuses`, `target`, `expiresBefore`, `channel`,
  `assignee`, `externalRef` and, from 0.1.3, `pauseId` (index `by_pause_id`, agbossjs/agboss#1520), in
  insertion order; indexes `by_status`, `by_channel`, `by_assignee` (multikey), `by_external_ref`
  (partial) and the partial deadline indexes `pending_by_expiry`, `pending_by_remind`.
- A channel's poll (agbossjs/agboss#1492) keeps its fields on the pause (`nextPollAt`, `pollClaimToken`, …,
  partial index `by_next_poll`); `claimPoll`, `reschedulePoll`, `releasePoll` and
  `resolveOnPollByTenantIdAndPauseId` are compare-and-sets by the claim's token. From 0.1.3 the last keeps
  the person the poll verified as the answer's actor, guarded like every pause actor.
- A timeout-changed notice keeps the change's own `actor` and `changeReason` in its mailbox.

## Which @agboss/core version does @agboss/mongodb need?

`@agboss/mongodb` has the same version as `@agboss/core` and is released right after it, as one train: version
0.1.3 declares the peer dependency `@agboss/core` `^0.1.3` and is built and tested against the
`@agboss/core@0.1.3` on npm (`.agboss-version.json`, `"source": "registry"`). Before 1.0 a minor release
may break the API; the exact public surface is
[`api/mongodb.api.md`](https://github.com/agbossjs/mongodb/blob/main/api/mongodb.api.md), and every change
is in the [CHANGELOG](https://github.com/agbossjs/mongodb/blob/main/CHANGELOG.md).

## How do I run the @agboss/mongodb tests?

`@agboss/mongodb`'s tests need a real replica set of **three** members started with
`--setParameter enableTestCommands=1` (`AGBOSS_MONGODB_TEST_URL`: the failover and retry tests force errors
with the server's fail points and step its primary down) and a standalone `mongod`
(`AGBOSS_MONGODB_STANDALONE_TEST_URL`: the start check must refuse it). Without them the run fails, never
skips.

```sh
npm ci && npm run pack:framework && npm run install:packed   # the core .agboss-version.json pins
npm run check                                                # the gate CI runs
npm run test:faults                                          # the fault suite (CI: 3 shards)
```

Locally, four containers sharing one network namespace, so the members' `localhost:<port>` names work
from the host too:

```sh
docker network create agboss-mongo
docker run -d --name agboss-mongo-rs1 --network agboss-mongo --cpus 0.5 --memory 2g \
  -p 127.0.0.1:57017-57020:57017-57020 mongo:7 mongod --replSet rs0 --port 57017 --bind_ip_all \
  --wiredTigerCacheSizeGB 0.25 --setParameter enableTestCommands=1
for i in 2 3; do docker run -d --name agboss-mongo-rs$i --network container:agboss-mongo-rs1 \
  --cpus 0.5 --memory 2g mongo:7 mongod --replSet rs0 --port 5701$((6 + i)) --bind_ip_all \
  --wiredTigerCacheSizeGB 0.25 --setParameter enableTestCommands=1; done
docker run -d --name agboss-mongo-standalone --network container:agboss-mongo-rs1 --cpus 0.5 \
  --memory 2g mongo:7 mongod --port 57020 --bind_ip_all --wiredTigerCacheSizeGB 0.25
docker exec agboss-mongo-rs1 mongosh --port 57017 --eval 'rs.initiate({_id:"rs0",members:[
  {_id:0,host:"localhost:57017",priority:2},{_id:1,host:"localhost:57018"},{_id:2,host:"localhost:57019"}]})'
export AGBOSS_MONGODB_TEST_URL='mongodb://localhost:57017,localhost:57018,localhost:57019/?replicaSet=rs0'
export AGBOSS_MONGODB_STANDALONE_TEST_URL='mongodb://localhost:57020/?directConnection=true'
```

### What do the @agboss/mongodb test suites prove?

The `@agboss/mongodb` suites hold every store to the core's contracts on a real replica set, and break
stores on purpose to show that the contracts catch what they claim to catch:

- [`tests/contracts/store-conformance.test.ts`](https://github.com/agbossjs/mongodb/blob/main/tests/contracts/store-conformance.test.ts)
  — every store through the core's `storeConformance`, nothing left out, the interleaving explorer included.
- [`tests/contracts/sabotage.test.ts`](https://github.com/agbossjs/mongodb/blob/main/tests/contracts/sabotage.test.ts)
  — broken stores must fail it: leases on the caller's clock, a check-then-write `acquire`, a fence check
  that only reads.
- [`tests/integration/failover.test.ts`](https://github.com/agbossjs/mongodb/blob/main/tests/integration/failover.test.ts)
  — a lease written at `w=1` is lost by a failover (two owners); at `w=majority` there is one.
- [`tests/integration/retries.test.ts`](https://github.com/agbossjs/mongodb/blob/main/tests/integration/retries.test.ts)
  — transient errors, unknown commit results, lost replies.
- [`tests/faults/`](https://github.com/agbossjs/mongodb/tree/main/tests/faults) — the core's fault suite:
  real pods killed, stopped, frozen and cut off the primary by a proxy each, the store history checked for
  linearizability; then the core's sabotages, each passing only when it charges twice
  (agbossjs/agboss#831). CI shards it (`AGBOSS_FAULT_SHARD=k/3`).

## How is @agboss/mongodb released?

`@agboss/mongodb` is published right after `@agboss/core`, by the maintainer only. A release pins the
published core (`node scripts/pin-framework.mjs --registry X.Y.Z`, `.agboss-version.json`
`source: "registry"`: `npm run pack:framework` then downloads the registry's tarballs and checks their
integrity). A pushed tag `mongodb-vX.Y.Z` runs `.github/workflows/release.yml`, which publishes with
provenance only when the tag is the package's version, the commit is on `main` and its CI passed. A pull
request touching the release path runs the workflow's dry run (`npm publish --dry-run`). See
[CONTRIBUTING.md](https://github.com/agbossjs/mongodb/blob/main/CONTRIBUTING.md) → Releasing.

## Which licence covers @agboss/mongodb?

`@agboss/mongodb` is licensed under the Apache License 2.0, like the AGBoss core. The full terms are in
[`LICENSE`](https://github.com/agbossjs/mongodb/blob/main/LICENSE) and the attribution notices in
[`NOTICE`](https://github.com/agbossjs/mongodb/blob/main/NOTICE), both shipped in the npm package.
