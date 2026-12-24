import type { DataMap } from "@agboss/core";
import {
  Amount,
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

/** The data maps of the stores that keep records, ledgers and pauses (agbossjs/agboss#1470). */

/** Records, threads, summaries, pause answers, status history and the builds (`ExecutionRecordRepository`). */
export const EXECUTION_RECORD_DATA_MAP: DataMap = {
  collections: {
    agboss_threads: collection(
      Delete,
      { [Tenant]: "tenantId", [Thread]: "threadId", [Owner]: "owner" },
      {
        [None]:
          "_id, tenantId, threadId, workflow, owner, createdAt, lastActiveAt, isSwept, sweepChecks, appendChecks",
      },
    ),
    agboss_execution_records: collection(
      Delete,
      { [Tenant]: "tenantId", [Thread]: "threadId", [Execution]: "runId" },
      {
        [Payload]: "task, replyWith, stopReason, steps",
        [Amount]: "costUsd",
        [None]:
          "_id, runId, tenantId, threadId, workflow, createdAt, status, route, promptVersion, modelVersion, replayOf, configVersion, configHash, seq, buildStamps",
      },
    ),
    agboss_execution_summaries: collection(
      Delete,
      { [Tenant]: "tenantId", [Thread]: "threadId" },
      {
        [Payload]: "text",
        [Amount]: "costUsd",
        [None]:
          "_id, tenantId, threadId, workflow, memory, fromTurnId, toTurnId, fromSeq, toSeq, turns, createdAt",
      },
    ),
    agboss_pause_answers: collection(
      Delete,
      { [Tenant]: "tenantId", [Root]: "rootExecutionId" },
      {
        [Payload]: "record",
        [Identity]: "actorIds",
        [None]: "_id, tenantId, rootExecutionId, askedAt, seq",
      },
      ["record", "actorIds"],
    ),
    agboss_thread_status_transitions: collection(
      Delete,
      { [Tenant]: "tenantId", [Thread]: "threadId" },
      {
        [Identity]: "actor, actorIds",
        [Payload]: "reason",
        [None]: "_id, tenantId, threadId, seq, fromStatus, toStatus, trigger, leaseToken, at",
      },
      ["actor", "actorIds"],
    ),
    agboss_snapshots: collection(
      Keep,
      {},
      {
        [None]: "_id, application, snapshotHash, snapshotFormatVersion, payload, createdAt",
      },
    ),
    agboss_builds: collection(
      Keep,
      {},
      {
        [None]:
          "_id, application, buildId, snapshotHash, buildSequence, snapshotFormatVersion, registeredAt, workflowConfigs",
      },
    ),
    agboss_build_instances: collection(
      Keep,
      {},
      {
        [None]: "_id, application, instanceId, buildId, snapshotHash, beatAt, isWorker",
      },
    ),
    agboss_execution_builds: collection(
      Delete,
      { [Tenant]: "tenantId", [Execution]: "rootExecutionId" },
      {
        [None]:
          "_id, tenantId, rootExecutionId, application, startedBuildId, startedSnapshotHash, startedBuildSequence, latestBuildId, latestSnapshotHash, latestBuildSequence, unattestedReason, status",
      },
    ),
    agboss_build_guards: collection(Keep, {}, { [None]: "_id, touches" }),
    agboss_sequences: collection(Keep, {}, { [None]: "_id, value" }),
  },
};

/** The cost ledger: amounts and opaque scope keys, no payload (`CostLedgerRepository`). */
export const COST_LEDGER_DATA_MAP: DataMap = {
  collections: {
    agboss_cost_counters: collection(Keep, {}, { [Amount]: "spentUsd, tokens", [None]: "_id" }),
    agboss_cost_max_spend: collection(
      Keep,
      {},
      {
        [Amount]: "maxSpendUsd, maxTokens",
        [None]: "_id",
      },
    ),
    agboss_cost_entries: collection(Keep, {}, { [None]: "_id, entry, madeAt, prunedBefore" }),
  },
};

/** Paused runs, pauses and their notices (`PausedExecutionRepository`). */
export const PAUSED_EXECUTION_DATA_MAP: DataMap = {
  collections: {
    agboss_paused_executions: collection(
      Delete,
      { [Tenant]: "tenantId", [Thread]: "threadId", [Execution]: "runId" },
      {
        [Payload]: "run",
        [Identity]: "actorIds",
        [None]: "_id, runId, workflowVersion, configHash, pausedAt, tenantId, threadId",
      },
      ["run", "actorIds"],
    ),
    agboss_pauses: collection(
      Delete,
      { [Tenant]: "tenantId", [Root]: "rootExecutionId" },
      {
        [Payload]: "record, closing, externalRef",
        [Identity]: "assignees, actorIds",
        [None]:
          "_id, tenantId, pauseId, rootExecutionId, stepKey, seq, status, isSent, resolvedAt, target, expiresAt, remindAt, expiryBound, channel, reassignedTo, reassignedFrom, askedAt, noticeWrites, nextPollAt, pollClaimedUntil, pollClaimToken, pollAttempts, pollConsecutiveFailures, lastPolledAt, refusedCandidateIds, shiftedHoldEpoch",
      },
      ["assignees", "record", "closing", "actorIds"],
    ),
    // an owner's or a thread's erasure reaches them through their pause, by (tenantId, pauseId) (D139)
    agboss_pause_notices: collection(
      Delete,
      { [Tenant]: "tenantId" },
      {
        [Identity]: "actorIds",
        [Payload]: "notices, problem",
        [None]:
          "_id, tenantId, pauseId, recipient, delivered, attempts, nextAttemptAt, headWrittenAt, isDead, claimToken, claimedUntil",
      },
      ["notices", "actorIds"],
    ),
    // no payload and no actor: a counter per tenant and bucket of ids, deleted with the tenant
    agboss_actor_markers: collection(
      Delete,
      { [Tenant]: "tenantId" },
      { [None]: "_id, tenantId, bucket, touches" },
    ),
    agboss_actor_rewrites: collection(
      Delete,
      { [Tenant]: "tenantId" },
      {
        [None]: "_id, tenantId, lookupHash, pseudonym, anonymiseOrgId, keyChecks",
      },
    ),
  },
};
