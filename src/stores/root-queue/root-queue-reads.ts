import {
  ExecutionRecordStatus,
  type QueuedRootExecution,
  type RootExecutionQueueCounts,
  type RunningRootPage,
} from "@agboss/core";
import type { Collection } from "mongodb";
import { z } from "zod";
import { rootOf, type RootDocument } from "./root-queue-documents.js";
import { behindFilter, CLAIMABLE, unreadFilter, type ClaimCodecs } from "./root-queue-filters.js";
import { CLAIM_ORDER, unreadHeadsOf } from "./root-queue-claim.js";

/** What the root queue reads of its documents without changing them (agbossjs/agboss#1614). */

/** The `Running` roots, a page at a time in key order (the tenant, then the execution id). */
export async function runningPageOf(
  queue: Collection<RootDocument>,
  limit: number,
  after: string | undefined,
): Promise<RunningRootPage> {
  const [tenantId = "", executionId = ""] = after === undefined ? [] : after.split("\u0000");
  const found = await queue
    .find({
      status: ExecutionRecordStatus.Running,
      ...(after === undefined
        ? {}
        : {
            $or: [{ tenantId: { $gt: tenantId } }, { tenantId, executionId: { $gt: executionId } }],
          }),
    })
    .sort({ tenantId: 1, executionId: 1 })
    .limit(limit + 1)
    .toArray();
  const items = found.slice(0, limit).map(rootOf);
  const last = items.at(-1);
  return {
    items,
    ...(found.length > limit && last !== undefined
      ? { nextCursor: `${last.tenantId}\u0000${last.executionId}` }
      : {}),
  };
}

const Counted = z.object({ _id: z.string(), n: z.number(), oldest: z.date().nullable() });

/** How many roots are queued and running, and when the longest-waiting queued one was queued: one aggregation over the claim index's status prefix. */
export async function countsOf(queue: Collection<RootDocument>): Promise<RootExecutionQueueCounts> {
  const groups = await queue
    .aggregate([
      {
        $match: { status: { $in: [ExecutionRecordStatus.Queued, ExecutionRecordStatus.Running] } },
      },
      { $group: { _id: "$status", n: { $sum: 1 }, oldest: { $min: "$queuedAt" } } },
    ])
    .toArray();
  const byStatus = new Map(groups.map((group) => [Counted.parse(group)._id, Counted.parse(group)]));
  const queued = byStatus.get(ExecutionRecordStatus.Queued);
  return {
    queued: queued?.n ?? 0,
    running: byStatus.get(ExecutionRecordStatus.Running)?.n ?? 0,
    oldestQueuedAt: queued?.oldest ?? undefined,
  };
}

/** What a claim with `codecs` skips (#1689): how many `Queued` roots (the unread, and the later ones of their threads), and the oldest `limit` unread ones. */
export async function codecBlockedOf(
  queue: Collection<RootDocument>,
  codecs: ClaimCodecs,
  limit: number,
): Promise<{ readonly count: number; readonly rows: readonly QueuedRootExecution[] }> {
  const unread = { ...CLAIMABLE, ...unreadFilter(codecs) };
  const heads = await unreadHeadsOf(queue, codecs);
  const waiting = await Promise.all(
    [...heads.values()].map((head) =>
      queue.countDocuments({ ...CLAIMABLE, $nor: [unreadFilter(codecs)], ...behindFilter(head) }),
    ),
  );
  // a limit of 0 is no limit to the server: it asks for the count alone
  const rows = limit === 0 ? [] : await queue.find(unread).sort(CLAIM_ORDER).limit(limit).toArray();
  return {
    count: (await queue.countDocuments(unread)) + waiting.reduce((sum, n) => sum + n, 0),
    rows: rows.map(rootOf),
  };
}
