import {
  ChildPlacement,
  ExecutionRecordStatus,
  type ChildClaimEligibility,
  type QueuedChildExecution,
} from "@agboss/core";
import type { Filter, UpdateFilter } from "mongodb";
import { z } from "zod";

/** The documents of the child queue (#333) and what its aggregation and its reads give. */

/** One queued child: the contract's fields, `_id` its tenant and execution. */
export interface QueuedDocument extends Omit<
  QueuedChildExecution,
  | "instanceId"
  | "claimedAt"
  | "endedAt"
  | "failure"
  | "placement"
  | "excludeInstanceId"
  | "buildId"
  | "snapshotHash"
  | "buildSequence"
  | "entryKey"
> {
  _id: string;
  placement?: ChildPlacement;
  excludeInstanceId?: string;
  instanceId?: string;
  claimedAt?: Date;
  endedAt?: Date;
  failure?: string;
  /** The build that queued it (agbossjs/agboss#1465): absent on a child queued by an instance with no build. */
  buildId?: string;
  snapshotHash?: string;
  buildSequence?: number;
  entryKey?: string;
}

const Stored = z.object({
  tenantId: z.string(),
  executionId: z.string(),
  rootExecutionId: z.string(),
  parentExecutionId: z.string(),
  rootWorkflow: z.string(),
  workflow: z.string(),
  depth: z.number(),
  status: z.enum(ExecutionRecordStatus),
  run: z.string(),
  queuedAt: z.date(),
  instanceId: z.string().optional(),
  claimedAt: z.date().optional(),
  endedAt: z.date().optional(),
  failure: z.string().optional(),
  placement: z.enum(ChildPlacement).optional(),
  excludeInstanceId: z.string().optional(),
  buildId: z.string().optional(),
  snapshotHash: z.string().optional(),
  buildSequence: z.number().int().optional(),
  entryKey: z.string().optional(),
});

/** The queue's depth, as one `$group` gives it (none when no row is queued or running). */
export const Depth = z.object({
  queued: z.number(),
  running: z.number(),
  oldest: z.date().nullable(),
});

/** The value of a field named in `$unset`: the server ignores it, whatever it is. */
// Stryker disable next-line StringLiteral: equivalent, `$unset` ignores the value of each field it names
export const UNSET = "";

const isStatus = (status: ExecutionRecordStatus) => ({ $eq: ["$status", status] });

/**
 * The queue's depth (agbossjs/agboss#485): one aggregation over the `status` prefix of the claims
 * index — the queued and running documents only, grouped once.
 */
export const DEPTH = [
  { $match: { status: { $in: [ExecutionRecordStatus.Queued, ExecutionRecordStatus.Running] } } },
  {
    $group: {
      _id: null,
      queued: { $sum: { $cond: [isStatus(ExecutionRecordStatus.Queued), 1, 0] } },
      running: { $sum: { $cond: [isStatus(ExecutionRecordStatus.Running), 1, 0] } },
      oldest: { $min: { $cond: [isStatus(ExecutionRecordStatus.Queued), "$queuedAt", null] } },
    },
  },
];

/** A document as the contract gives it back. */
export const childOf = (found: unknown): QueuedChildExecution => {
  const {
    instanceId,
    claimedAt,
    endedAt,
    failure,
    placement,
    excludeInstanceId,
    buildId,
    snapshotHash,
    buildSequence,
    entryKey,
    ...child
  } = Stored.parse(found);
  return {
    ...child,
    ...{ instanceId, claimedAt, endedAt, failure, placement, excludeInstanceId },
    ...{ buildId, snapshotHash, buildSequence, entryKey },
  };
};

/**
 * What a claiming build may take (agbossjs/agboss#1465, `mayClaim` of the core): a child with no
 * `snapshotHash` as before; one that has it only when its rank is at most the claimer's **and** its
 * `(snapshotHash, entryKey)` is one of the claimer's entries — in the claim's own filter, so of two
 * builds that read one child as claimable the server decides. A child that names a snapshot but no rank
 * or no entry matches no clause (fail closed). No eligibility: no filter.
 */
export const eligibleFor = (
  eligibility: ChildClaimEligibility | undefined,
): Filter<QueuedDocument> => {
  if (eligibility === undefined) return {};
  const unfiltered: Filter<QueuedDocument> = { snapshotHash: null as never };
  if (eligibility.entries.length === 0) return unfiltered;
  return {
    $or: [
      unfiltered,
      {
        $and: [
          { buildSequence: { $lte: eligibility.buildSequence } },
          {
            $or: eligibility.entries.map((entry) => ({
              snapshotHash: entry.snapshotHash,
              entryKey: entry.entryKey,
            })),
          },
        ],
      },
    ],
  };
};

/**
 * What `saveIfAbsent` writes (agbossjs/agboss#333, #1286, #1465): the document a queued child is, the states an
 * existing one may be saved over (paused, resumed; or running under the claim the caller names), and the update — the
 * placement and the build as the save names them, a stale one of an earlier queueing cleared.
 */
export function queuedWriteOf(child: QueuedChildExecution): {
  readonly again: Filter<QueuedDocument>[];
  readonly update: UpdateFilter<QueuedDocument>;
} {
  const { tenantId, executionId, rootExecutionId, parentExecutionId, rootWorkflow } = child;
  const queued = {
    ...{ tenantId, executionId, rootExecutionId, parentExecutionId, rootWorkflow },
    ...{ workflow: child.workflow, depth: child.depth, run: child.run, queuedAt: child.queuedAt },
    status: ExecutionRecordStatus.Queued,
  };
  const again: Filter<QueuedDocument>[] = [
    { status: ExecutionRecordStatus.Paused },
    ...(child.claimedAt === undefined
      ? []
      : [{ status: ExecutionRecordStatus.Running, claimedAt: child.claimedAt }]),
  ];
  const optional = {
    placement: child.placement,
    excludeInstanceId: child.excludeInstanceId,
    buildId: child.buildId,
    snapshotHash: child.snapshotHash,
    buildSequence: child.buildSequence,
    entryKey: child.entryKey,
  };
  const entries = Object.entries(optional);
  const given = entries.filter(([, value]) => value !== undefined);
  const unset = entries
    .filter(([, value]) => value === undefined)
    .map(([field]): [string, string] => [field, UNSET]);
  return {
    again,
    update: {
      $set: { ...queued, ...Object.fromEntries<unknown>(given) },
      $unset: {
        instanceId: UNSET,
        claimedAt: UNSET,
        endedAt: UNSET,
        failure: UNSET,
        ...Object.fromEntries<unknown>(unset),
      },
    },
  };
}
