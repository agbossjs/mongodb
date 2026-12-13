import type { DataMap } from "@agboss/core";
import {
  ClearField,
  collection,
  Delete,
  Execution,
  Identity,
  Keep,
  None,
  Owner,
  Payload,
  Root,
  Tenant,
  Thread,
} from "./data-map-builders.js";

/** The data maps of the stores that keep a tree's marks, keys, checkpoints, history and queue (agbossjs/agboss#1470). */

/** Leases, the tree's fence document, the minted execution ids and the erasure jobs (`ExecutionLeaseRepository`). */
export const EXECUTION_LEASE_DATA_MAP: DataMap = {
  collections: {
    agboss_execution_leases: collection(
      Keep,
      { [Tenant]: "tenantId", [Root]: "rootExecutionId" },
      {
        [None]:
          "_id, tenantId, rootExecutionId, holderInstanceId, token, leaseEpoch, expiresAt, released, yielded, superseded, finished, previousHolder, previousToken, checkedAt, yieldedAt, fenceChecks",
      },
    ),
    agboss_tree_fences: collection(
      ClearField,
      {
        [Tenant]: "tenantId",
        [Root]: "rootExecutionId",
        [Owner]: "ownerId",
        [Thread]: "threadId",
      },
      {
        [Payload]: "externalPauseReason, pendingSteer",
        [None]:
          "_id, tenantId, rootExecutionId, cancelRequestedAt, stopRequestedAt, stopMode, isExternallyPaused, externalPauseMode, fencedThroughToken, erasedAt, holdReason, holdBuild, heldAt, liftAt, holdEpoch, ownerId, threadId, fenceChecks",
      },
    ),
    // who owns a thread: deleted LAST of all (by `finishErasure`, after every store's data), so a crash mid-erase can still prove it
    agboss_thread_owners: collection(
      Delete,
      { [Tenant]: "tenantId", [Owner]: "owner", [Thread]: "threadId" },
      { [None]: "_id, tenantId, threadId, owner" },
    ),
    agboss_erasure_jobs: collection(
      Keep,
      { [Tenant]: "tenantId", [Owner]: "ownerId", [Thread]: "threadId" },
      {
        // `sealedActorId`: the actor id of an actor job as AEAD ciphertext, null as soon as the job ends (#1453 decision 118)
        [None]:
          "_id, tenantId, kind, selectorKey, ownerId, threadId, actorHash, sealedActorId, status, options, state, createdAt, epoch, leaseUntil",
      },
    ),
    agboss_erasure_blocks: collection(
      Keep,
      { [Tenant]: "tenantId", [Owner]: "ownerId", [Thread]: "threadId" },
      { [None]: "_id, tenantId, kind, ownerId, threadId" },
    ),
    agboss_execution_ids: collection(
      Keep,
      { [Tenant]: "tenantId", [Execution]: "_id", [Root]: "rootExecutionId" },
      { [None]: "_id, tenantId, rootExecutionId" },
    ),
  },
};

/** The keys of a tree (`ExecutionTreeRepository`). */
export const EXECUTION_TREE_DATA_MAP: DataMap = {
  collections: {
    agboss_execution_tree_keys: collection(
      Delete,
      { [Tenant]: "tenantId", [Root]: "rootExecutionId" },
      { [Payload]: "value", [None]: "_id, tenantId, rootExecutionId" },
    ),
  },
};

/** The agent loop's checkpoints and their writes (`MongoCheckpointSaver`). */
export const CHECKPOINT_DATA_MAP: DataMap = {
  collections: {
    agboss_checkpoints: collection(
      Delete,
      { [Tenant]: "tenantId", [Thread]: "threadId", [Root]: "rootId" },
      {
        [Payload]: "checkpoint, metadata",
        [None]:
          "_id, tenantId, threadId, namespace, checkpointId, parentCheckpointId, rootId, checkpointType, metadataType, step",
      },
    ),
    agboss_checkpoint_writes: collection(
      Delete,
      { [Tenant]: "tenantId", [Thread]: "threadId", [Root]: "rootId" },
      {
        [Payload]: "value",
        [None]:
          "_id, tenantId, threadId, rootId, namespace, checkpointId, taskId, index, seq, position, channel, valueType",
      },
    ),
  },
};

/** The execution history: one document per kept root, its record a payload (`ExecutionHistoryRepository`). */
export const EXECUTION_HISTORY_DATA_MAP: DataMap = {
  collections: {
    agboss_execution_history: collection(
      Delete,
      { [Tenant]: "tenantId", [Thread]: "threadId", [Execution]: "executionId" },
      {
        [Payload]: "record, feedback, anomalies, steers",
        [Identity]: "actorIds",
        [None]:
          "_id, tenantId, executionId, threadId, startedAt, startedMs, endedAt, workflow, route, status, anomalyCodes, feedbackCount, anomalyCount, payloadCompacted, rev",
      },
      ["record", "actorIds", "steers"],
    ),
  },
};

/**
 * What the lease store's `eraseData` executes while the stores are erased: its map without the thread owners, which
 * `finishErasure` deletes in the transaction that completes the job — after every store — so a crash mid-erase can still
 * prove which threads an owner holds.
 */
export const LEASE_ERASED_MID_PHASE: DataMap = {
  collections: Object.fromEntries(
    Object.entries(EXECUTION_LEASE_DATA_MAP.collections).filter(
      ([name]) => name !== "agboss_thread_owners",
    ),
  ),
};

/** The child queue: ids, state and the build (`ChildExecutionQueueRepository`). */
export const CHILD_QUEUE_DATA_MAP: DataMap = {
  collections: {
    agboss_child_execution_queue: collection(
      Delete,
      { [Tenant]: "tenantId", [Root]: "rootExecutionId" },
      {
        [Payload]: "failure",
        [None]:
          "_id, tenantId, executionId, rootExecutionId, parentExecutionId, rootWorkflow, workflow, depth, status, run, queuedAt, instanceId, claimedAt, endedAt, placement, excludeInstanceId, buildId, snapshotHash, buildSequence, entryKey",
      },
    ),
  },
};
