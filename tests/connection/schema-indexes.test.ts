/**
 * agbossjs/agboss#81: the stores' indexes as the migration makes them, written out here once more
 * and compared whole: each collection's secondary indexes by name, in key order, with their
 * direction, uniqueness and partial filter. An index of another key, another direction, not unique
 * or not partial is a different plan or a missing guarantee (a unique `by_step`, `by_seq` is a
 * unique key, never a check in the code), and no other test tells it: a dropped field of an
 * index changes no result, only what the server can promise. A change of the schema changes this
 * table with it.
 */
import { describe, expect, it } from "vitest";
import { Collections } from "../../src/index.js";
import { testDatabase } from "../support/database.js";
import { connectionTo } from "../support/stores.js";

const database = testDatabase();

type Key = readonly (readonly [string, 1 | -1])[];
interface Expected {
  readonly name: string;
  readonly key: Key;
  readonly unique?: true;
  readonly partial?: object;
}

const up = (...fields: string[]): Key => fields.map((field) => [field, 1]);

/** `deleteExpired`'s index (#1317): the documents whose `expiresAt` is a date. */
const EXPIRY: Expected = {
  name: "by_expiry",
  key: up("expiresAt"),
  partial: { expiresAt: { $type: "date" } },
};

const EXPECTED: Readonly<Record<string, readonly Expected[]>> = {
  [Collections.TreeFences]: [
    { name: "by_owner", key: up("tenantId", "ownerId", "rootExecutionId") },
    { name: "by_thread", key: up("tenantId", "threadId", "rootExecutionId") },
    { name: "by_root", key: up("tenantId", "rootExecutionId") },
    {
      name: "held",
      key: up("tenantId", "rootExecutionId"),
      partial: { holdReason: { $type: "string" } },
    },
  ],
  [Collections.ThreadOwners]: [{ name: "by_owner", key: up("tenantId", "owner", "threadId") }],
  [Collections.ExecutionIds]: [{ name: "by_root", key: up("tenantId", "rootExecutionId") }],
  [Collections.Snapshots]: [{ name: "by_application", key: up("application", "snapshotHash") }],
  [Collections.ErasureJobs]: [
    {
      name: "one_unfinished",
      key: up("selectorKey"),
      unique: true,
      partial: { status: { $in: ["blocked", "erasing"] } },
    },
    {
      name: "by_created",
      key: up("createdAt", "_id"),
      partial: { status: { $in: ["blocked", "erasing"] } },
    },
  ],
  [Collections.ErasureBlocks]: [
    { name: "by_keys", key: up("tenantId", "kind", "ownerId", "threadId") },
  ],
  [Collections.ActorRewrites]: [{ name: "by_tenant", key: up("tenantId", "lookupHash") }],
  [Collections.FencedEffectMarks]: [EXPIRY],
  [Collections.FencedKeyLocks]: [EXPIRY],
  [Collections.CostEntries]: [{ name: "by_made_at", key: up("madeAt") }],
  [Collections.FencedEffectResults]: [
    EXPIRY,
    { name: "by_owner", key: up("tenantId", "ownerId") },
    { name: "by_thread", key: up("tenantId", "threadId") },
    { name: "by_root", key: up("tenantId", "rootExecutionId") },
  ],
  [Collections.OutboundCalls]: [
    { name: "by_tree", key: up("tenantId", "rootExecutionId", "seq") },
    { name: "by_status", key: up("tenantId", "status", "seq") },
    EXPIRY,
  ],
  [Collections.ExecutionAuditLog]: [
    { name: "by_tree", key: up("tenantId", "rootExecutionId", "occurredAt", "_id") },
    { name: "by_occurred_at", key: up("occurredAt") },
  ],
  [Collections.ExecutionRecords]: [
    { name: "by_seq", key: up("seq"), unique: true },
    { name: "by_thread", key: up("tenantId", "threadId", "seq") },
    { name: "by_run", key: up("tenantId", "runId", "seq") },
    { name: "by_status", key: up("status", "seq") },
    { name: "by_version", key: up("workflow", "promptVersion", "seq") },
    { name: "by_workflow", key: up("workflow", "seq") },
  ],
  [Collections.ThreadStatusTransitions]: [
    { name: "by_thread", key: up("tenantId", "threadId", "seq"), unique: true },
    { name: "by_actor", key: up("tenantId", "actorIds") },
  ],
  [Collections.Threads]: [
    {
      name: "idle",
      key: up("workflow", "lastActiveAt", "tenantId", "threadId"),
      partial: { isSwept: false },
    },
    { name: "by_owner", key: up("tenantId", "owner") },
    { name: "by_thread", key: up("tenantId", "threadId") },
  ],
  [Collections.Builds]: [
    { name: "by_sequence", key: up("application", "buildSequence"), unique: true },
  ],
  [Collections.BuildInstances]: [{ name: "by_beat", key: up("application", "beatAt") }],
  [Collections.ExecutionBuilds]: [
    {
      name: "by_latest",
      key: up("application", "status", "latestSnapshotHash", "latestBuildSequence"),
    },
    { name: "by_application_root", key: up("application", "tenantId", "rootExecutionId") },
    { name: "by_root", key: up("tenantId", "rootExecutionId") },
  ],
  [Collections.PausedExecutions]: [
    { name: "by_thread", key: up("tenantId", "threadId") },
    { name: "by_actor", key: up("tenantId", "actorIds") },
  ],
  [Collections.ExecutionSummaries]: [
    { name: "by_thread", key: up("tenantId", "threadId", "memory", "toSeq") },
  ],
  [Collections.PauseAnswers]: [
    { name: "by_tree", key: up("tenantId", "rootExecutionId", "askedAt", "seq") },
    { name: "by_actor", key: up("tenantId", "actorIds") },
  ],
  [Collections.ExecutionTreeKeys]: [{ name: "by_tree", key: up("tenantId", "rootExecutionId") }],
  [Collections.Pauses]: [
    { name: "by_step", key: up("tenantId", "rootExecutionId", "stepKey"), unique: true },
    { name: "by_tree", key: up("tenantId", "rootExecutionId", "seq") },
    { name: "by_resolution", key: up("status", "resolvedAt") },
    {
      name: "pending_by_expiry",
      key: up("status", "expiresAt"),
      partial: { status: "pending", expiresAt: { $type: "date" } },
    },
    {
      name: "pending_by_remind",
      key: up("status", "remindAt"),
      partial: { status: "pending", remindAt: { $type: "date" } },
    },
    { name: "by_tenant", key: up("tenantId", "status", "target", "seq") },
    {
      name: "reassigned_unsent",
      key: up("askedAt", "tenantId", "pauseId"),
      partial: { status: "pending", isSent: false, reassignedFrom: { $exists: true } },
    },
    {
      name: "open",
      key: up("status", "seq"),
      partial: { status: { $in: ["pending", "resolved"] } },
    },
    { name: "by_status", key: up("status", "seq") },
    { name: "by_channel", key: up("channel", "status", "seq") },
    { name: "by_assignee", key: up("assignees", "seq") },
    { name: "by_actor", key: up("tenantId", "actorIds") },
    {
      name: "by_next_poll",
      key: up("nextPollAt", "tenantId", "pauseId"),
      partial: { status: "pending", nextPollAt: { $type: "date" } },
    },
    {
      name: "by_external_ref",
      key: up("externalRef", "seq"),
      partial: { externalRef: { $exists: true } },
    },
    { name: "by_pause_id", key: up("pauseId", "seq") },
  ],
  [Collections.PauseNotices]: [
    { name: "due", key: up("isDead", "nextAttemptAt") },
    { name: "stale", key: up("isDead", "headWrittenAt") },
    { name: "by_pause", key: up("pauseId", "tenantId") },
    { name: "by_actor", key: up("tenantId", "actorIds") },
  ],
  [Collections.ChildExecutionQueue]: [
    {
      name: "by_claim",
      key: [
        ["status", 1],
        ["depth", -1],
        ["queuedAt", 1],
      ],
    },
    { name: "by_tree", key: up("tenantId", "rootExecutionId") },
  ],
  [Collections.RootExecutionQueue]: [
    { name: "by_claim", key: up("status", "queuedAt", "executionId") },
    {
      name: "by_key",
      key: up("tenantId", "idempotencyKeyDigest"),
      unique: true,
      partial: { idempotencyKeyDigest: { $type: "string" } },
    },
    { name: "by_thread", key: up("tenantId", "threadId", "status", "queuedAt") },
    {
      name: "by_experiment",
      key: up("experimentId", "status"),
      partial: { experimentId: { $type: "string" } },
    },
    { name: "by_ended", key: up("endedAt"), partial: { endedAt: { $type: "date" } } },
    { name: "by_owner", key: up("tenantId", "ownerId") },
    { name: "by_execution", key: up("executionId") },
  ],
  [Collections.ExecutionStreamHeads]: [
    { name: "by_expiry", key: up("expiresAt"), partial: { expiresAt: { $type: "date" } } },
    { name: "by_owner", key: up("tenantId", "ownerId") },
    { name: "by_thread", key: up("tenantId", "threadId") },
    { name: "by_root", key: up("rootExecutionId") },
  ],
  [Collections.ExecutionStreamEvents]: [
    { name: "by_tree", key: up("tenantId", "rootExecutionId", "seq"), unique: true },
    { name: "by_owner", key: up("tenantId", "ownerId") },
    { name: "by_thread", key: up("tenantId", "threadId") },
  ],
  [Collections.ExecutionHistory]: [
    { name: "by_actor", key: up("tenantId", "actorIds") },
    { name: "by_execution", key: up("executionId", "startedMs") },
    { name: "by_thread", key: up("tenantId", "threadId", "startedMs") },
    { name: "by_tenant_start", key: up("tenantId", "startedMs", "executionId") },
    { name: "by_start", key: up("startedMs", "tenantId", "executionId") },
    { name: "by_workflow", key: up("workflow", "startedMs", "tenantId", "executionId") },
    { name: "by_route", key: up("route", "startedMs", "tenantId", "executionId") },
    { name: "by_status", key: up("status", "startedMs", "tenantId", "executionId") },
    {
      name: "with_feedback",
      key: up("startedMs", "tenantId", "executionId"),
      partial: { feedbackCount: { $gt: 0 } },
    },
    {
      name: "with_anomaly",
      key: up("startedMs", "tenantId", "executionId"),
      partial: { anomalyCount: { $gt: 0 } },
    },
    { name: "by_ended_at", key: up("endedAt") },
    {
      name: "compactable",
      key: up("endedAt", "_id"),
      partial: { payloadCompacted: false, feedbackCount: 0, anomalyCount: 0 },
    },
  ],
  [Collections.MeshRequests]: [{ name: "by_expiry", key: up("expiresAt") }],
  [Collections.A2ATasks]: [
    {
      name: "by_owner",
      key: [
        ["endpoint", 1],
        ["tenantId", 1],
        ["ownerId", 1],
        ["statusAt", -1],
        ["taskId", -1],
      ],
    },
    { name: "by_endpoint", key: up("endpoint", "state", "statusAt") },
    { name: "by_tenant_owner", key: up("tenantId", "ownerId") },
    { name: "by_context", key: up("tenantId", "contextId") },
    { name: "by_task_id", key: up("tenantId", "taskId") },
  ],
  [Collections.A2AMessages]: [
    { name: "by_task", key: up("tenantId", "taskId") },
    { name: "by_endpoint", key: up("endpoint", "taskId", "savedAt") },
  ],
  [Collections.A2ADirectMessages]: [
    { name: "by_in_flight", key: up("state", "expiresAt") },
    { name: "by_endpoint", key: up("endpoint", "state", "completedAt") },
    { name: "by_tenant_owner", key: up("tenantId", "ownerId") },
    { name: "by_context", key: up("tenantId", "contextId") },
  ],
  [Collections.Checkpoints]: [
    {
      name: "by_thread",
      key: [
        ["threadId", 1],
        ["namespace", 1],
        ["checkpointId", -1],
      ],
    },
    { name: "by_checkpoint", key: [["checkpointId", -1]] },
    {
      name: "latest_by_step",
      key: [
        ["threadId", 1],
        ["namespace", 1],
        ["step", -1],
        ["checkpointId", -1],
      ],
    },
    { name: "by_root", key: up("rootId") },
  ],
  [Collections.CheckpointWrites]: [
    { name: "by_checkpoint", key: up("threadId", "namespace", "checkpointId", "seq", "position") },
    { name: "by_root", key: up("rootId") },
  ],
};

/** What the server lists of one collection's indexes but its `_id` one, by name. */
async function indexesOf(collection: string): Promise<Expected[]> {
  const listed = await connectionTo(database.url())
    .db.collection(collection)
    .listIndexes()
    .toArray();
  return listed
    .filter((one) => one.name !== "_id_")
    .map((one) => ({
      name: String(one.name),
      key: Object.entries(one.key as Record<string, 1 | -1>),
      ...(one.unique === true ? { unique: true as const } : {}),
      ...(one.partialFilterExpression === undefined
        ? {}
        : { partial: one.partialFilterExpression as object }),
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

describe("agbossjs/agboss#81: the indexes of the stores' collections", () => {
  it.each(Object.entries(EXPECTED))("%s", async (collection, expected) => {
    expect(await indexesOf(collection)).toEqual(
      [...expected].sort((left, right) => left.name.localeCompare(right.name)),
    );
  });

  it("no collection has an index this table does not name", async () => {
    const withIndexes = Object.values(Collections).filter(
      (name) => !(name in EXPECTED) && name !== Collections.SchemaVersion,
    );
    for (const collection of withIndexes) expect(await indexesOf(collection)).toEqual([]);
  });
});
