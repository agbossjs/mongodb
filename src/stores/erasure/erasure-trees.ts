import { ErasureKind, type ErasureScope, type ScopedTree, type ScopedTreePage } from "@agboss/core";
import type { ClientSession, Db, Filter } from "mongodb";
import { z } from "zod";
import { Collections } from "../../connection/collections.js";
import { treeIdOf } from "../keys.js";
import { fencesOf, type FenceDocument } from "../tree-fence.js";

/**
 * The trees a scope reaches and their irreversible `erasedAt` on MongoDB (agbossjs/agboss#1471,
 * ADR-0037): the fence documents carry the tree's owner and thread (written by the claim of its execution
 * id); for a tenant, the roots of `agboss_execution_ids` that no fence document names are trees too (a claim
 * that carried no key), found by their id document.
 */

const Tree = z.object({
  tenantId: z.string(),
  rootExecutionId: z.string(),
  ownerId: z.string().nullish(),
  threadId: z.string().nullish(),
  cancelRequestedAt: z.date().nullish(),
  erasedAt: z.date().nullish(),
});

/** Root ids in the order the database keeps them (the simple collation: byte for byte, UTF-8), not by UTF-16 code units. */
const byBytes = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

/** The fence documents of a scope: its tenant, and its owner or thread when it names one. */
function filterOf(scope: ErasureScope): Filter<FenceDocument> {
  if (scope.kind === ErasureKind.Owner) return { tenantId: scope.tenantId, ownerId: scope.ownerId };
  if (scope.kind === ErasureKind.Thread)
    return { tenantId: scope.tenantId, threadId: scope.threadId };
  return { tenantId: scope.tenantId };
}

/** One page of the trees whose fence documents carry the scope's keys, ordered by root execution id. */
export async function scopedTrees(
  db: Db,
  scope: ErasureScope,
  page: { readonly after?: string | undefined; readonly limit: number },
): Promise<ScopedTreePage> {
  const after = page.after ?? "";
  const keyed = await fencesOf(db)
    .find({ ...filterOf(scope), rootExecutionId: { $gt: after } })
    .sort({ rootExecutionId: 1 })
    .limit(page.limit + 1)
    .toArray();
  const rows = keyed.map((found) => Tree.parse(found));
  if (scope.kind === ErasureKind.Tenant)
    rows.push(...(await unkeyedRoots(db, scope, after, page.limit + 1)));
  rows.sort((a, b) => byBytes(a.rootExecutionId, b.rootExecutionId));
  const shown = rows.slice(0, page.limit);
  const items: ScopedTree[] = shown.map((row) => ({
    tenantId: row.tenantId,
    rootExecutionId: row.rootExecutionId,
    ...(row.ownerId == null ? {} : { ownerId: row.ownerId }),
    ...(row.threadId == null ? {} : { threadId: row.threadId }),
    isCancelRequested: row.cancelRequestedAt != null,
    isErased: row.erasedAt != null,
  }));
  const last = shown.at(-1);
  return rows.length > page.limit && last !== undefined
    ? { items, next: last.rootExecutionId }
    : { items };
}

/** The roots of a tenant's claimed execution ids that no fence document names, after `after`. */
async function unkeyedRoots(
  db: Db,
  scope: { readonly tenantId: string },
  after: string,
  limit: number,
): Promise<z.infer<typeof Tree>[]> {
  const roots = await db
    .collection<{ _id: string; tenantId: string; rootExecutionId?: string }>(
      Collections.ExecutionIds,
    )
    .distinct("rootExecutionId", { tenantId: scope.tenantId, rootExecutionId: { $gt: after } });
  const names = roots
    .filter((root): root is string => typeof root === "string")
    .sort(byBytes)
    .slice(0, limit);
  const named = new Set(
    (
      await fencesOf(db)
        .find(
          { _id: { $in: names.map((root) => treeIdOf(scope.tenantId, root)) } },
          { projection: { rootExecutionId: 1 } },
        )
        .toArray()
    ).map((found) => found.rootExecutionId),
  );
  return names
    .filter((root) => !named.has(root))
    .map((root) => ({ tenantId: scope.tenantId, rootExecutionId: root }));
}

/**
 * `erasedAt` on the tree's fence document (once, irreversible: no update unsets it) with the keys it was started
 * for, its free-text pause reason, its pending directive (agbossjs/agboss#1529) and the framework's hold (#1604: its reason,
 * build and instants; `holdEpoch` and the fence stay) cleared — on every call, so a repeat clears what a write left; whether
 * this call set it.
 */
export async function markedErased(
  db: Db,
  session: ClientSession,
  tree: {
    readonly tenantId: string;
    readonly rootExecutionId: string;
    readonly ownerId?: string | undefined;
    readonly threadId?: string | undefined;
  },
  now: Date,
): Promise<boolean> {
  const before = await fencesOf(db).findOneAndUpdate(
    { _id: treeIdOf(tree.tenantId, tree.rootExecutionId) },
    [
      {
        $set: {
          tenantId: { $ifNull: ["$tenantId", { $literal: tree.tenantId }] },
          rootExecutionId: { $ifNull: ["$rootExecutionId", { $literal: tree.rootExecutionId }] },
          erasedAt: { $ifNull: ["$erasedAt", now] },
          ownerId: { $ifNull: ["$ownerId", tree.ownerId ?? null] },
          threadId: { $ifNull: ["$threadId", tree.threadId ?? null] },
        },
      },
      {
        $unset: [
          "externalPauseReason",
          "pendingSteer",
          "holdReason",
          "holdBuild",
          "heldAt",
          "liftAt",
        ],
      },
    ],
    { upsert: true, returnDocument: "before", session },
  );
  return before?.erasedAt == null;
}
