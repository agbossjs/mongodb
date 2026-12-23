import {
  ExecutionRecordStatus,
  type RootClaimEligibility,
  type RootExecutionQueueRepository,
} from "@agboss/core";
import type { Document, Filter } from "mongodb";
import type { RootDocument } from "./root-queue-documents.js";

/** What a worker claims with: the codecs it reads, and the instant before which a row is claimed whatever its codec (#1689). */
export type ClaimCodecs = NonNullable<
  Parameters<RootExecutionQueueRepository["claimNextQueued"]>[1]
>;

/** What a claim may take, as filters (agbossjs/agboss#1614, #1465 R11, #1665, #1689). */

/** The queued rows no erasure has tombstoned. */
export const CLAIMABLE: Filter<RootDocument> = {
  status: ExecutionRecordStatus.Queued,
  erased: { $ne: true },
};

/**
 * What the claiming build may start: a row pinned to a build is its build's alone, a row with no `snapshotHash` is as before,
 * else its rank is at most the claimer's and its `(snapshotHash, entryKey)` is among the pairs the claimer proved compatible.
 */
export function eligibleFilter(
  eligibility: RootClaimEligibility | undefined,
): Filter<RootDocument> {
  if (eligibility === undefined) return { targetBuildId: null };
  return {
    $and: [
      { $or: [{ targetBuildId: null }, { targetBuildId: eligibility.selfBuildId ?? null }] },
      {
        $or: [
          { snapshotHash: null },
          {
            buildSequence: { $lte: eligibility.buildSequence },
            // no pair, no row: `$or` of an empty list is refused by the server
            $or:
              eligibility.entries.length === 0
                ? [{ _id: { $in: [] } }]
                : eligibility.entries.map(({ snapshotHash, entryKey }) => ({
                    snapshotHash,
                    entryKey,
                  })),
          },
        ],
      },
    ],
  };
}

/** A row whose payload codec the claimer cannot read and that was queued within the wait: the claim skips it. */
export const unreadFilter = (codecs: ClaimCodecs): Document => ({
  payloadCodec: { $type: "string", $nin: [...codecs.known] },
  queuedAt: { $gte: codecs.giveUpBefore },
});

/** The rows after `head` of its thread, in the claim's order: they wait behind it. */
export const behindFilter = (head: {
  readonly tenantId: string;
  readonly threadId: string;
  readonly queuedAt: Date;
  readonly executionId: string;
}): Document => ({
  tenantId: head.tenantId,
  threadId: head.threadId,
  $or: [
    { queuedAt: { $gt: head.queuedAt } },
    { queuedAt: head.queuedAt, executionId: { $gt: head.executionId } },
  ],
});
