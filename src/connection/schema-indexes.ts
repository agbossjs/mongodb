import type { Document, IndexDescription } from "mongodb";
import { Collections, type CollectionName } from "./collections.js";

/**
 * The indexes of the collections 0.1.2 adds or reshapes (agbossjs/agboss#1030, #1458, #1465, #1471), kept apart from
 * `schema.ts`'s older ones: the history's keyset and filters, the tree fences, the erasure's jobs, blocks and
 * rewrites, and the builds. Each list is made by a call, so a mutant of one that throws is a failing test (#103).
 */

export const ascending = (...fields: readonly string[]): Record<string, 1> =>
  Object.fromEntries(fields.map((field) => [field, 1 as const]));

export const index = (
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

export const INDEXES_0_1_2: Readonly<
  Partial<Record<CollectionName, () => readonly IndexDescription[]>>
> = {
  // #1030: the keyset `(startedMs, tenantId, executionId)` of the history's `query`, each filter on its
  // own index so a search is one bounded index scan and never a sort in memory; the feedback and the
  // anomaly filters are partial indexes of the documents that have one; the sweep of #865 walks the
  // ended documents no mark or feedback protects
  [Collections.ExecutionHistory]: () => [
    // an anonymisation reads the records that name an actor by this (#1471): a multikey index on `actorIds`
    index("by_actor", ascending("tenantId", "actorIds")),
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
  // #1458: the held trees, listed in the order of their keys
  [Collections.TreeFences]: () => [
    // #1471: the trees of an owner or a thread, by root execution id
    index("by_owner", ascending("tenantId", "ownerId", "rootExecutionId"), false, {
      ownerId: { $type: "string" },
    }),
    index("by_thread", ascending("tenantId", "threadId", "rootExecutionId"), false, {
      threadId: { $type: "string" },
    }),
    index("held", ascending("tenantId", "rootExecutionId"), false, {
      holdReason: { $type: "string" },
    }),
  ],
  // #1471: one unfinished job per selector; the blocks looked up by a start's keys
  [Collections.ErasureJobs]: () => [
    index("one_unfinished", ascending("selectorKey"), true, {
      status: { $in: ["blocked", "erasing"] },
    }),
    index("by_created", ascending("createdAt", "_id"), false, {
      status: { $in: ["blocked", "erasing"] },
    }),
  ],
  [Collections.ErasureBlocks]: () => [
    index("by_keys", ascending("tenantId", "kind", "ownerId", "threadId")),
  ],
  [Collections.ActorRewrites]: () => [index("by_tenant", ascending("tenantId", "lookupHash"))],
  // #1465: the builds of an application by rank (unique: two builds never share one), the liveness of
  // its instances, and the resting executions by the build they rest under
  [Collections.Builds]: () => [
    index("by_sequence", ascending("application", "buildSequence"), true),
  ],
  [Collections.BuildInstances]: () => [index("by_beat", ascending("application", "beatAt"))],
  [Collections.ExecutionBuilds]: () => [
    index(
      "by_latest",
      ascending("application", "status", "latestSnapshotHash", "latestBuildSequence"),
    ),
    index("by_application_root", ascending("application", "tenantId", "rootExecutionId")),
  ],
};
