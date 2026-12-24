import type { DataMap } from "@agboss/core";
import {
  collection,
  Delete,
  None,
  Owner,
  Payload,
  PayloadTombstone,
  Root,
  Tenant,
  Thread,
} from "./data-map-builders.js";

/** The data map of the durable root queue (agbossjs/agboss#1614, #1470). */

/**
 * The roots accepted by `app.enqueue`: the payload is nulled (and `erased` raised) by an erasure of the scope, the key and the
 * mark stay, so a replay of a business key is refused; a root with no business key has nothing to refuse, and is deleted.
 */
export const ROOT_EXECUTION_QUEUE_DATA_MAP: DataMap = {
  collections: {
    agboss_root_execution_queue: collection(
      PayloadTombstone,
      { [Tenant]: "tenantId", [Root]: "executionId", [Owner]: "ownerId", [Thread]: "threadId" },
      {
        [Payload]: "payload",
        [None]:
          "_id, tenantId, executionId, threadId, ownerId, workflow, start, entryKey, status, tenantWeight, queuedAt, instanceId, claimedAt, endedAt, buildId, snapshotHash, buildSequence, idempotencyKeyDigest, fingerprint, idempotencyExpiresAt, scheduleSlotKey, targetBuildId, targetProfile, experimentId, variantId, isShadowDryRun, erased, payloadCodec",
      },
    ),
  },
};

/**
 * The execution streams (agbossjs/agboss#1613): a head per tree and its ring buffer of events. The event is masked before it is
 * kept (#1150) and carries no actor, so there is nothing to pseudonymise: an erasure deletes the documents.
 */
export const EXECUTION_STREAM_DATA_MAP: DataMap = {
  collections: {
    agboss_execution_stream_heads: collection(
      Delete,
      { [Tenant]: "tenantId", [Root]: "rootExecutionId", [Thread]: "threadId", [Owner]: "ownerId" },
      {
        [None]:
          "_id, tenantId, rootExecutionId, threadId, ownerId, firstSeq, lastSeq, isTerminal, updatedAt, expiresAt",
      },
    ),
    agboss_execution_stream_events: collection(
      Delete,
      { [Tenant]: "tenantId", [Root]: "rootExecutionId", [Thread]: "threadId", [Owner]: "ownerId" },
      {
        [Payload]: "event",
        [None]:
          "_id, tenantId, rootExecutionId, threadId, ownerId, seq, executionId, parentExecutionId, workflow, at",
      },
    ),
  },
};
