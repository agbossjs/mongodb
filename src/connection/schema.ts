import type { Db, Document, IndexDescription } from "mongodb";
import { z } from "zod";
import { MongoCollationNotSimpleError } from "../errors.js";
import { Collections, type CollectionName } from "./collections.js";
import { createLedgerEntries } from "./ledger-mark.js";

/**
 * The stores' collections and indexes (agbossjs/agboss#527), made by the migration
 * (`migrateMongodb`, `agboss-mongodb migrate`, or a start with `SchemaSetup.MigrateOnStart`) —
 * idempotent, so concurrent runs end in one schema (agbossjs/agboss#891: versioned in
 * `schema-version.ts`). Each
 * collection is created with the simple collation; one an operator made with another collation
 * (`{ locale: "en", strength: 2 }` would make `Zoë-17` and `zoe-17` one key, a second charge) is
 * refused with `MongoCollationNotSimpleError` before any store writes. A unique key is always `_id` or a
 * unique index here, never a check in the code. The ledger's pruning mark is made with its
 * collection, in one transaction (agbossjs/agboss#798): a start that finds the collection leaves it
 * alone — a mark missing there was deleted, and is never seeded again.
 */

const ascending = (...fields: readonly string[]): Record<string, 1> =>
  Object.fromEntries(fields.map((field) => [field, 1 as const]));

const index = (
  name: string,
  key: Record<string, 1 | -1>,
  unique = false,
  partial?: Document,
): IndexDescription => ({
  name,
  key,
  ...(unique ? { unique: true } : {}),
  ...(partial === undefined ? {} : { partialFilterExpression: partial }),
});

/** A pending pause's deadline field is a date: without the `$type`, null and missing ones would fill the index and sort first. */
const pendingWith = (field: string): Document => ({
  status: "pending",
  [field]: { $type: "date" },
});

/** The index `deleteExpired` walks: the documents whose `expiresAt` is a date. */
const expiryIndex = (): IndexDescription =>
  index("by_expiry", ascending("expiresAt"), false, { expiresAt: { $type: "date" } });

/**
 * The secondary indexes of each collection (its `_id` is the primary key), each list made by a call: a mutant of
 * one that throws is then a failing test, which kills it, not an error of every test file's import, which
 * Stryker leaves out of the score (agbossjs/mongodb#103).
 */
const INDEXES: Readonly<Partial<Record<CollectionName, () => readonly IndexDescription[]>>> = {
  // `deleteExpired` (#1317): the rows with a date; `null` is `Ttl.Forever`, never removed
  [Collections.FencedEffectMarks]: () => [expiryIndex()],
  [Collections.FencedKeyLocks]: () => [expiryIndex()],
  // the sweep's prune of the ledger's entries (agbossjs/agboss#771)
  [Collections.CostEntries]: () => [index("by_made_at", ascending("madeAt"))],
  [Collections.FencedEffectResults]: () => [expiryIndex()],
  [Collections.OutboundCalls]: () => [
    index("by_tree", ascending("tenantId", "rootExecutionId", "seq")),
    index("by_status", ascending("tenantId", "status", "seq")),
    // `deleteExpired`: an ended call's `expiresAt` (a date; none for a pending call or `Ttl.Forever`)
    index("by_expiry", ascending("expiresAt"), false, { expiresAt: { $type: "date" } }),
  ],
  [Collections.ExecutionAuditLog]: () => [
    index("by_tree", ascending("tenantId", "rootExecutionId", "occurredAt", "_id")),
    index("by_occurred_at", ascending("occurredAt")),
  ],
  [Collections.ExecutionRecords]: () => [
    index("by_seq", ascending("seq"), true),
    index("by_thread", ascending("tenantId", "threadId", "seq")),
    // agbossjs/agboss#808: a run's record by its id (findByTenantIdAndRunId)
    index("by_run", ascending("tenantId", "runId", "seq")),
    index("by_status", ascending("status", "seq")),
    index("by_version", ascending("workflow", "promptVersion", "seq")),
    index("by_workflow", ascending("workflow", "seq")),
  ],
  [Collections.ThreadStatusTransitions]: () => [
    index("by_thread", ascending("tenantId", "threadId", "seq"), true),
  ],
  [Collections.Threads]: () => [
    index("idle", ascending("workflow", "lastActiveAt"), false, { isSwept: false }),
  ],
  // #1458: the held trees, listed in the order of their keys
  [Collections.TreeFences]: () => [
    index("held", ascending("tenantId", "rootExecutionId"), false, {
      holdReason: { $type: "string" },
    }),
  ],
  // #1465: the builds of an application by rank (unique: two builds never share one), the liveness of
  // its instances, and the resting executions by the build they rest under
  [Collections.Builds]: () => [
    index("by_sequence", ascending("application", "buildSequence"), true),
  ],
  [Collections.BuildInstances]: () => [index("by_beat", ascending("application", "beatAt"))],
  [Collections.ExecutionBuilds]: () => [
    index("by_latest", ascending("application", "latestSnapshotHash", "latestBuildSequence")),
    index("by_application_root", ascending("application", "tenantId", "rootExecutionId")),
  ],
  [Collections.ExecutionSummaries]: () => [
    index("by_thread", ascending("tenantId", "threadId", "memory", "toSeq")),
  ],
  [Collections.PauseAnswers]: () => [
    index("by_tree", ascending("tenantId", "rootExecutionId", "askedAt", "seq")),
  ],
  [Collections.ExecutionTreeKeys]: () => [
    index("by_tree", ascending("tenantId", "rootExecutionId")),
  ],
  [Collections.Pauses]: () => [
    index("by_step", ascending("tenantId", "rootExecutionId", "stepKey"), true),
    index("by_tree", ascending("tenantId", "rootExecutionId", "seq")),
    index("by_resolution", ascending("status", "resolvedAt")),
    // schema 2 (#938): the deadline and reminder scans, a tenant's pages, the open look
    index("pending_by_expiry", ascending("status", "expiresAt"), false, pendingWith("expiresAt")),
    index("pending_by_remind", ascending("status", "remindAt"), false, pendingWith("remindAt")),
    index("by_tenant", ascending("tenantId", "status", "target", "seq")),
    // #946: the replacements a reassignment made that are still pending and unsent, in the re-send
    // scan's own order and keyset
    index("reassigned_unsent", ascending("askedAt", "tenantId", "pauseId"), false, {
      status: "pending",
      isSent: false,
      reassignedFrom: { $exists: true },
    }),
    index("open", ascending("status", "seq"), false, { status: { $in: ["pending", "resolved"] } }),
    // #1307e: a listing's filters, the cross-tenant page (no tenant prefix) and the three fields it
    // filters by — the status scan in insertion order for any status set, the channel with it, who has
    // the pause (a multikey index: any member of a pool matches), the reference a channel gave
    // (only the pauses that have one)
    index("by_status", ascending("status", "seq")),
    index("by_channel", ascending("channel", "status", "seq")),
    index("by_assignee", ascending("assignees", "seq")),
    // #1492: the channel's due polls, in the order the scan reads them; only a pending pause with a
    // scheduled poll (`$type: "date"`: a cleared poll is `null`, which `$exists: true` would match)
    index("by_next_poll", ascending("nextPollAt", "tenantId", "pauseId"), false, {
      status: "pending",
      nextPollAt: { $type: "date" },
    }),
    index("by_external_ref", ascending("externalRef", "seq"), false, {
      externalRef: { $exists: true },
    }),
  ],
  [Collections.PauseNotices]: () => [
    index("due", ascending("isDead", "nextAttemptAt")),
    index("stale", ascending("isDead", "headWrittenAt")),
    index("by_pause", ascending("pauseId", "tenantId")),
  ],
  [Collections.ChildExecutionQueue]: () => [
    index("by_claim", { status: 1, depth: -1, queuedAt: 1 }),
    index("by_tree", ascending("tenantId", "rootExecutionId")),
  ],
  // #1030: the keyset `(startedMs, tenantId, executionId)` of the history's `query`, each filter on its
  // own index so a search is one bounded index scan and never a sort in memory; the feedback and the
  // anomaly filters are partial indexes of the documents that have one; the sweep of #865 walks the
  // ended documents no mark or feedback protects
  [Collections.ExecutionHistory]: () => [
    index("by_execution", ascending("executionId", "startedMs")),
    index("by_thread", ascending("tenantId", "threadId", "startedMs")),
    index("by_tenant_start", ascending("tenantId", "startedMs", "executionId")),
    index("by_start", ascending("startedMs", "tenantId", "executionId")),
    index("by_workflow", ascending("workflow", "startedMs", "tenantId", "executionId")),
    index("by_route", ascending("route", "startedMs", "tenantId", "executionId")),
    index("by_status", ascending("status", "startedMs", "tenantId", "executionId")),
    index("with_feedback", ascending("startedMs", "tenantId", "executionId"), false, {
      feedbackCount: { $gt: 0 },
    }),
    index("with_anomaly", ascending("startedMs", "tenantId", "executionId"), false, {
      anomalyCount: { $gt: 0 },
    }),
    index("by_ended_at", ascending("endedAt")),
    index("compactable", ascending("endedAt", "_id"), false, {
      payloadCompacted: false,
      feedbackCount: 0,
      anomalyCount: 0,
    }),
  ],
  [Collections.MeshRequests]: () => [index("by_expiry", ascending("expiresAt"))],
  // agbossjs/agboss#824: ListTasks (a caller's tasks, newest status first) and the retention sweep;
  // each row names its `endpoint` (#1320)
  [Collections.A2ATasks]: () => [
    index("by_owner", { endpoint: 1, tenantId: 1, ownerId: 1, statusAt: -1, taskId: -1 }),
    index("by_endpoint", ascending("endpoint", "state", "statusAt")),
  ],
  [Collections.A2AMessages]: () => [
    index("by_task", ascending("tenantId", "taskId")),
    // the sweep's orphans and direct claims (task id "") of an endpoint older than its cutoff
    index("by_endpoint", ascending("endpoint", "taskId", "savedAt")),
  ],
  // agbossjs/agboss#860: the lost attempts in flight, and the per-endpoint retention sweep (#1320)
  [Collections.A2ADirectMessages]: () => [
    index("by_in_flight", ascending("state", "expiresAt")),
    index("by_endpoint", ascending("endpoint", "state", "completedAt")),
  ],
  [Collections.Checkpoints]: () => [
    index("by_thread", { threadId: 1, namespace: 1, checkpointId: -1 }),
    index("by_checkpoint", { checkpointId: -1 }),
    // agbossjs/agboss#962: a thread's newest checkpoint by step, then id: one index walk
    index("latest_by_step", { threadId: 1, namespace: 1, step: -1, checkpointId: -1 }),
    // #1321d: a tree's checkpoints by the root execution id stored with each
    index("by_root", ascending("rootId")),
  ],
  [Collections.CheckpointWrites]: () => [
    index("by_checkpoint", ascending("threadId", "namespace", "checkpointId", "seq", "position")),
    index("by_root", ascending("rootId")),
  ],
};

const CollectionInfo = z.object({
  name: z.string(),
  options: z.object({ collation: z.object({ locale: z.string() }).optional() }),
});

/** The collections that exist with a collation other than the simple one. */
export async function collatedCollectionsOf(db: Db): Promise<string[]> {
  const names: string[] = Object.values(Collections);
  const found = await db.listCollections({ name: { $in: names } }).toArray();
  return found
    .map((info) => CollectionInfo.parse(info))
    .filter((info) => (info.options.collation?.locale ?? "simple") !== "simple")
    .map((info) => info.name);
}

const SIMPLE_COLLATION = { locale: "simple" };

// Stryker disable next-line ObjectLiteral: equivalent, a collection made with no collation has the simple one
const SIMPLE_COLLECTION = { collation: SIMPLE_COLLATION };

/** Creates `name` with the simple collation unless it exists — the ledger's with its mark. */
async function createIfMissing(db: Db, name: string, existing: ReadonlySet<string>): Promise<void> {
  if (existing.has(name)) return;
  if (name === Collections.CostEntries) return createLedgerEntries(db);
  try {
    await db.createCollection(name, SIMPLE_COLLECTION);
  } catch (error) {
    // another instance created it in between (NamespaceExists): it is there, as wanted
    if (z.object({ code: z.literal(48) }).safeParse(error).success) return;
    throw error;
  }
}

/**
 * Every collection and index of the stores, made if missing — the ledger's mark with its collection
 * —; a collection with a non-simple collation fails with `MongoCollationNotSimpleError`, naming it.
 */
export async function ensureSchema(db: Db): Promise<void> {
  await requireSimpleCollation(db);
  const existing = await existingCollectionsOf(db);
  for (const name of Object.values(Collections)) {
    await createIfMissing(db, name, existing);
    const indexes = INDEXES[name]?.();
    if (indexes !== undefined) await db.collection(name).createIndexes([...indexes]);
  }
}

/** Fails with `MongoCollationNotSimpleError` when a stores' collection has another collation. */
export async function requireSimpleCollation(db: Db): Promise<void> {
  const collated = await collatedCollectionsOf(db);
  if (collated.length > 0) throw new MongoCollationNotSimpleError({ collections: collated });
}

/** The names of the collections the database has. */
export async function existingCollectionsOf(db: Db): Promise<ReadonlySet<string>> {
  const infos = await db.listCollections({}, { nameOnly: true }).toArray();
  return new Set(infos.map((info) => info.name));
}
