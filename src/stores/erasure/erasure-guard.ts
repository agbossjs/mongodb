import { erasedFencedOf } from "@agboss/core/stores";
import type { ClientSession, Db } from "mongodb";
import { treeIdOf } from "../keys.js";
import { COUNT_CHECK, fencesOf, seedStages } from "../tree-fence.js";

/**
 * The erasure guard of a payload write (agbossjs/agboss#1471, D25), in the write's own transaction: the tree's fence
 * document is written first (`fenceChecks`, a real change) and `erasedAt` read after it, so an erasure that marks the
 * tree and this write cannot both commit — whichever commits second conflicts and runs again on a snapshot that holds
 * the other. An erased tree refuses the write with `ExecutionError.Erased`, nothing written. A write that names no
 * root has nothing to guard.
 */
export async function assertNotErased(
  db: Db,
  session: ClientSession,
  tree: { readonly tenantId: string; readonly rootExecutionId: string | undefined },
  operation: string,
): Promise<void> {
  const { tenantId, rootExecutionId } = tree;
  if (rootExecutionId === undefined) return;
  if (await isErasedIn(db, session, { tenantId, rootExecutionId }))
    throw erasedFencedOf({
      scopeKey: operation,
      tenantId,
      leaseExecutionId: rootExecutionId,
      rootExecutionId,
      token: 0,
      name: operation,
    });
}

/**
 * Whether the tree is erased, asked as the guard of a write in its transaction: the fence document is written first
 * (`fenceChecks`, a real change), so an erasure that marks the tree and this write cannot both commit.
 */
export async function isErasedIn(
  db: Db,
  session: ClientSession,
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
): Promise<boolean> {
  const _id = treeIdOf(tree.tenantId, tree.rootExecutionId);
  await fencesOf(db).updateOne({ _id }, [...seedStages(tree), COUNT_CHECK], {
    upsert: true,
    session,
  });
  const fence = await fencesOf(db).findOne({ _id }, { session, projection: { erasedAt: 1 } });
  return fence?.erasedAt != null;
}
