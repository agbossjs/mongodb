import { ExecutionRecordStatus, type QueuedRootExecution } from "@agboss/core";
import type { Collection, Filter } from "mongodb";
import { rootOf, type RootDocument } from "./root-queue-documents.js";
import {
  behindFilter,
  CLAIMABLE,
  eligibleFilter,
  unreadFilter,
  type ClaimCodecs,
} from "./root-queue-filters.js";
import type { RootClaimEligibility } from "@agboss/core";

/** The claim of the root queue (agbossjs/agboss#1614, #1689): the longest-waiting row the claimer may take, in one atomic update. */

/** The order a queue claims in: the longest-waiting first, ties by execution id. */
export const CLAIM_ORDER = { queuedAt: 1, executionId: 1 } as const;

/** The update that makes a queued row the claim of `instanceId` at `at`. */
export const claimUpdate = (
  instanceId: string,
  at: Date,
): { readonly $set: Partial<RootDocument> } => ({
  $set: { status: ExecutionRecordStatus.Running, instanceId, claimedAt: at },
});

/**
 * The earliest unread row of each thread (a thread's later rows wait behind it, so a claim never runs a thread's rows out of
 * order past an unread one): by `tenantId` and `threadId`.
 */
export async function unreadHeadsOf(
  queue: Collection<RootDocument>,
  codecs: ClaimCodecs,
): Promise<ReadonlyMap<string, RootDocument>> {
  const heads = new Map<string, RootDocument>();
  const unread = queue.find({ ...CLAIMABLE, ...unreadFilter(codecs) }).sort(CLAIM_ORDER);
  for await (const row of unread) {
    const key = JSON.stringify([row.tenantId, row.threadId]);
    if (!heads.has(key)) heads.set(key, row);
  }
  return heads;
}

/** Whether `row` is passed over by a claim with those heads: an unread row itself, or one behind an unread head of its thread. */
export function isPassedOver(
  row: RootDocument,
  heads: ReadonlyMap<string, RootDocument>,
  codecs: ClaimCodecs,
): boolean {
  const isUnread =
    row.payloadCodec !== null &&
    !codecs.known.includes(row.payloadCodec) &&
    row.queuedAt.getTime() >= codecs.giveUpBefore.getTime();
  const head = heads.get(JSON.stringify([row.tenantId, row.threadId]));
  return (
    isUnread ||
    (head !== undefined &&
      (head.queuedAt.getTime() < row.queuedAt.getTime() ||
        (head.queuedAt.getTime() === row.queuedAt.getTime() && head.executionId < row.executionId)))
  );
}

/** Claims the first row of `filter` that no unread head holds back, one conditional update at a time. */
async function claimedPast(
  queue: Collection<RootDocument>,
  filter: Filter<RootDocument>,
  codecs: ClaimCodecs,
  claim: ReturnType<typeof claimUpdate>,
): Promise<RootDocument | null> {
  const heads = await unreadHeadsOf(queue, codecs);
  for await (const row of queue.find(filter).sort(CLAIM_ORDER)) {
    if (isPassedOver(row, heads, codecs)) continue;
    // a row another instance claimed meanwhile is no match: the next one is tried
    const claimed = await queue.findOneAndUpdate({ _id: row._id, ...CLAIMABLE }, claim, {
      returnDocument: "after",
    });
    if (claimed !== null) return claimed;
  }
  return null;
}

/** The longest-waiting `Queued` root the claimer may take, claimed for `instanceId` at `at`; `undefined` when there is none. */
export async function claimedRoot(
  queue: Collection<RootDocument>,
  claim: { readonly instanceId: string; readonly at: Date },
  eligibility: RootClaimEligibility | undefined,
  codecs: ClaimCodecs | undefined,
): Promise<QueuedRootExecution | undefined> {
  const filter: Filter<RootDocument> = { ...CLAIMABLE, ...eligibleFilter(eligibility) };
  const update = claimUpdate(claim.instanceId, claim.at);
  const claimed =
    codecs === undefined
      ? await queue.findOneAndUpdate(filter, update, { sort: CLAIM_ORDER, returnDocument: "after" })
      : await claimedPast(queue, filter, codecs, update);
  return claimed === null ? undefined : rootOf(claimed);
}

export { behindFilter };
