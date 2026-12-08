import type { DataMap } from "@agboss/core";
import {
  collection,
  Delete,
  Keep,
  None,
  Owner,
  Payload,
  PayloadTombstone,
  Root,
  Tenant,
  Thread,
} from "./data-map-builders.js";

/** The data maps of the stores of calls, limits and the A2A endpoint (agbossjs/agboss#1470). */

/** Fenced effects: results and keys keep their idempotency key and mark, their payload is nulled (`FencedEffectRepository`). */
export const FENCED_EFFECT_DATA_MAP: DataMap = {
  collections: {
    agboss_fenced_effect_results: collection(
      PayloadTombstone,
      { [Tenant]: "tenantId", [Owner]: "ownerId", [Thread]: "threadId", [Root]: "rootExecutionId" },
      {
        // the business key's fingerprint is a hash of what a person wrote: a payload, erased with the result (#1471)
        [Payload]: "result, origin, fingerprint",
        [None]: "_id, token, storedAt, expiresAt, tenantId, ownerId, threadId, rootExecutionId",
      },
    ),
    agboss_fenced_effect_marks: collection(
      Keep,
      {},
      {
        [None]: "_id, highestToken, storedAt, expiresAt",
      },
    ),
    agboss_fenced_key_locks: collection(Keep, {}, { [None]: "_id, locks, lockedAt, expiresAt" }),
  },
};

/** Outbound calls keep their intent's key and state, the request and the result are nulled (`OutboundCallRepository`). */
export const OUTBOUND_CALL_DATA_MAP: DataMap = {
  collections: {
    agboss_outbound_calls: collection(
      PayloadTombstone,
      { [Tenant]: "tenantId", [Owner]: "ownerId", [Thread]: "threadId", [Root]: "rootExecutionId" },
      {
        [Payload]: "record",
        [None]:
          "_id, seq, tenantId, rootExecutionId, status, attempt, attemptOwner, expiresAt, ownerId, threadId",
      },
    ),
  },
};

/** The audit log: opaque ids and tokens only (`ExecutionAuditLogRepository`). */
export const EXECUTION_AUDIT_LOG_DATA_MAP: DataMap = {
  collections: {
    agboss_execution_lease_events: collection(
      Keep,
      { [Tenant]: "tenantId", [Root]: "rootExecutionId" },
      { [None]: "_id, tenantId, rootExecutionId, occurredAt, record" },
    ),
  },
};

/** Rate limits: counters of a provider or a key, no person (`RateLimitRepository`). */
export const RATE_LIMIT_DATA_MAP: DataMap = {
  collections: {
    agboss_rate_limit_slots: collection(Keep, {}, { [None]: "_id, slots" }),
    agboss_rate_limit_windows: collection(
      Keep,
      {},
      {
        [None]: "_id, buckets, lastTotal, lastAccepted",
      },
    ),
    agboss_rate_limit_pauses: collection(Keep, {}, { [None]: "_id, pausedUntil" }),
  },
};

/** Trusted mesh requests: tenant only by design (`MeshRequestRepository`). */
export const MESH_REQUEST_DATA_MAP: DataMap = {
  collections: {
    agboss_mesh_requests: collection(
      Delete,
      { [Tenant]: "tenantId" },
      {
        [Payload]: "response",
        [None]:
          "_id, tenantId, peer, idempotencyKey, tool, requestHash, createdAt, expiresAt, attemptId, lockedUntil",
      },
    ),
  },
};

/** A2A tasks and their messages (`A2ATaskRepository`): erased on a tenant, an owner and a thread (`contextId`, D139). */
export const A2A_TASK_DATA_MAP: DataMap = {
  collections: {
    agboss_a2a_tasks: collection(
      Delete,
      { [Tenant]: "tenantId", [Owner]: "ownerId", [Thread]: "contextId", [Root]: "taskId" },
      {
        [Payload]: "status",
        [None]:
          "_id, endpoint, tenantId, taskId, ownerId, contextId, skill, state, version, acceptedAt, statusAt, callerPeer, meshBodyHash",
      },
    ),
    agboss_a2a_messages: collection(
      Delete,
      { [Tenant]: "tenantId", [Owner]: "ownerId" },
      {
        [Payload]: "reply",
        [None]: "_id, endpoint, tenantId, ownerId, messageId, requestHash, taskId, savedAt",
      },
    ),
  },
};

/** Direct A2A messages (`A2ADirectMessageRepository`). */
export const A2A_DIRECT_MESSAGE_DATA_MAP: DataMap = {
  collections: {
    agboss_a2a_direct_messages: collection(
      Delete,
      { [Tenant]: "tenantId", [Owner]: "ownerId", [Thread]: "contextId" },
      {
        [Payload]: "reply",
        [None]:
          "_id, endpoint, tenantId, ownerId, messageId, requestHash, skill, contextId, state, attemptId, startedAt, expiresAt, callsModel, createdAt, callerPeer, meshBodyHash, completedAt",
      },
    ),
  },
};
