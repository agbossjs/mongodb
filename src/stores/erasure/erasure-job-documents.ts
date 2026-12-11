import { ErasureKind, ErasureStatus, type ErasureJob, type ErasureSelector } from "@agboss/core";
import { z } from "zod";

/** The documents of the erasure jobs and blocks, and the job a document is (agbossjs/agboss#1469, #1471). */

/** One request, as its document keeps it. */
export interface JobDocument {
  _id: string;
  tenantId: string;
  kind: ErasureKind;
  selectorKey: string;
  ownerId: string | null;
  threadId: string | null;
  actorHash: string | null;
  sealedActorId: string | null;
  status: ErasureStatus;
  options: string;
  state: string;
  createdAt: number;
  epoch: number;
  leaseUntil: number;
}

/** The block of one unfinished scope: `""` where the kind names no such key. */
export interface BlockDocument {
  _id: string;
  tenantId: string;
  kind: ErasureKind;
  ownerId: string;
  threadId: string;
}

const Stored = z.object({
  _id: z.string(),
  tenantId: z.string(),
  kind: z.enum(ErasureKind),
  ownerId: z.string().nullable(),
  threadId: z.string().nullable(),
  actorHash: z.string().nullable(),
  sealedActorId: z.string().nullable(),
  status: z.enum(ErasureStatus),
  options: z.string(),
  state: z.string(),
  createdAt: z.number(),
  epoch: z.number().int(),
});

/** The key a job's kind names its selector by: a document without it is corrupt, never a selector of an empty key. */
function keyOf(value: string | null): string {
  if (value === null) throw new Error("an erasure job document lacks the key its kind names");
  return value;
}

function selectorOf(row: z.infer<typeof Stored>): ErasureSelector {
  const { tenantId } = row;
  if (row.kind === ErasureKind.Owner)
    return { kind: row.kind, tenantId, ownerId: keyOf(row.ownerId) };
  if (row.kind === ErasureKind.Thread)
    return { kind: row.kind, tenantId, threadId: keyOf(row.threadId) };
  if (row.kind === ErasureKind.Actor)
    return { kind: row.kind, tenantId, lookupHash: keyOf(row.actorHash) };
  return { kind: ErasureKind.Tenant, tenantId };
}

/** A job document as the core's `ErasureJob`. */
export function jobOf(found: unknown): ErasureJob {
  const row = Stored.parse(found);
  return {
    jobId: row._id,
    selector: selectorOf(row),
    status: row.status,
    options: row.options,
    state: row.state,
    createdAt: row.createdAt,
    epoch: row.epoch,
    ...(row.sealedActorId === null ? {} : { sealedActorId: row.sealedActorId }),
  };
}
