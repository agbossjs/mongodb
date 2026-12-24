import { ExecutionRecordStatus, type QueuedRootExecution } from "@agboss/core";
import { z } from "zod";
import { idOf } from "../keys.js";

/**
 * The documents of the root queue (agbossjs/agboss#1614, ADR-0045), read back validated: `_id` is the tenant and the execution
 * id (`idOf`), an absent optional field is `null` in the document, `entryKey` is `"${workflow}:${start}"` — what a claim's
 * eligibility is matched on. The payload is the application's (or its AEAD ciphertext), never read here.
 */

/** One queued root as kept. */
export interface RootDocument {
  _id: string;
  tenantId: string;
  executionId: string;
  threadId: string;
  ownerId: string | null;
  workflow: string;
  start: string;
  entryKey: string;
  status: ExecutionRecordStatus;
  payload: string | null;
  payloadCodec: string | null;
  tenantWeight: number;
  queuedAt: Date;
  instanceId: string | null;
  claimedAt: Date | null;
  endedAt: Date | null;
  buildId: string | null;
  snapshotHash: string | null;
  buildSequence: number | null;
  idempotencyKeyDigest: string | null;
  fingerprint: string | null;
  /** `null` with a key: it never runs out; without a key: none. */
  idempotencyExpiresAt: Date | null;
  scheduleSlotKey: string | null;
  targetBuildId: string | null;
  targetProfile: string | null;
  experimentId: string | null;
  variantId: string | null;
  isShadowDryRun: boolean | null;
  erased: boolean;
}

const STATUSES = Object.values(ExecutionRecordStatus) as [
  ExecutionRecordStatus,
  ...ExecutionRecordStatus[],
];
const text = z.string().nullable().default(null);
const date = z.date().nullable().default(null);

const Stored = z.object({
  tenantId: z.string(),
  executionId: z.string(),
  threadId: z.string(),
  ownerId: text,
  workflow: z.string(),
  start: z.string(),
  status: z.enum(STATUSES),
  payload: z.string().nullable(),
  payloadCodec: text,
  tenantWeight: z.number(),
  queuedAt: z.date(),
  instanceId: text,
  claimedAt: date,
  endedAt: date,
  buildId: text,
  snapshotHash: text,
  buildSequence: z.number().nullable().default(null),
  idempotencyKeyDigest: text,
  fingerprint: text,
  idempotencyExpiresAt: date,
  scheduleSlotKey: text,
  targetBuildId: text,
  targetProfile: text,
  experimentId: text,
  variantId: text,
  isShadowDryRun: z.boolean().nullable().default(null),
  erased: z.boolean().default(false),
});

/** A field the root does not have is absent in the contract's row, `null` in the document. */
const unnull = <TValue>(value: TValue | null): TValue | undefined => value ?? undefined;

/** A stored document as the contract gives it back. */
export function rootOf(found: unknown): QueuedRootExecution {
  const stored = Stored.parse(found);
  return {
    tenantId: stored.tenantId,
    executionId: stored.executionId,
    threadId: stored.threadId,
    ownerId: unnull(stored.ownerId),
    workflow: stored.workflow,
    start: stored.start,
    status: stored.status,
    payload: stored.payload,
    payloadCodec: unnull(stored.payloadCodec),
    tenantWeight: stored.tenantWeight,
    queuedAt: stored.queuedAt,
    instanceId: unnull(stored.instanceId),
    claimedAt: unnull(stored.claimedAt),
    endedAt: unnull(stored.endedAt),
    buildId: unnull(stored.buildId),
    snapshotHash: unnull(stored.snapshotHash),
    buildSequence: unnull(stored.buildSequence),
    idempotencyKeyDigest: unnull(stored.idempotencyKeyDigest),
    fingerprint: unnull(stored.fingerprint),
    // absent without a key; `null`: a key that never runs out
    idempotencyExpiresAt:
      stored.idempotencyKeyDigest === null ? undefined : stored.idempotencyExpiresAt,
    scheduleSlotKey: unnull(stored.scheduleSlotKey),
    targetBuildId: unnull(stored.targetBuildId),
    targetProfile: unnull(stored.targetProfile),
    experimentId: unnull(stored.experimentId),
    variantId: unnull(stored.variantId),
    isShadowDryRun: unnull(stored.isShadowDryRun),
    erased: stored.erased ? true : undefined,
  };
}

/** An absent field as the `null` of the document. */
const orNull = <TValue>(value: TValue | undefined): TValue | null => value ?? null;

/** The document a `Queued` root is saved as. */
export const documentOf = (root: QueuedRootExecution): RootDocument => ({
  _id: idOf(root.tenantId, root.executionId),
  tenantId: root.tenantId,
  executionId: root.executionId,
  threadId: root.threadId,
  ownerId: orNull(root.ownerId),
  workflow: root.workflow,
  start: root.start,
  entryKey: `${root.workflow}:${root.start}`,
  status: ExecutionRecordStatus.Queued,
  payload: root.payload,
  payloadCodec: orNull(root.payloadCodec),
  tenantWeight: root.tenantWeight,
  queuedAt: root.queuedAt,
  instanceId: null,
  claimedAt: null,
  endedAt: null,
  buildId: orNull(root.buildId),
  snapshotHash: orNull(root.snapshotHash),
  buildSequence: orNull(root.buildSequence),
  idempotencyKeyDigest: orNull(root.idempotencyKeyDigest),
  fingerprint: orNull(root.fingerprint),
  idempotencyExpiresAt: orNull(root.idempotencyExpiresAt),
  scheduleSlotKey: orNull(root.scheduleSlotKey),
  targetBuildId: orNull(root.targetBuildId),
  targetProfile: orNull(root.targetProfile),
  experimentId: orNull(root.experimentId),
  variantId: orNull(root.variantId),
  isShadowDryRun: orNull(root.isShadowDryRun),
  erased: false,
});
