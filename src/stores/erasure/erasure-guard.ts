import { erasedFencedOf } from "@agboss/core/stores";
import type { ClientSession, Db, UpdateResult } from "mongodb";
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

/** The tree's fence document written (made when there is none): the write an erasure's mark conflicts with. */
const writtenFence = (
  db: Db,
  session: ClientSession,
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
): Promise<UpdateResult> =>
  fencesOf(db).updateOne(
    { _id: treeIdOf(tree.tenantId, tree.rootExecutionId) },
    [...seedStages(tree), COUNT_CHECK],
    { upsert: true, session },
  );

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
  await writtenFence(db, session, tree);
  const fence = await fencesOf(db).findOne({ _id }, { session, projection: { erasedAt: 1 } });
  return fence?.erasedAt != null;
}

/**
 * `isErasedIn` for a write that is no claim (a queued root, agbossjs/agboss#1614): a fence document it had to make itself is
 * deleted again in the transaction — left behind it would name a tree that never ran. The key was written all the same, so
 * an erasure that marks the tree meanwhile still conflicts with this write.
 */
export async function isErasedLeavingNone(
  db: Db,
  session: ClientSession,
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
): Promise<boolean> {
  const _id = treeIdOf(tree.tenantId, tree.rootExecutionId);
  const { upsertedCount } = await writtenFence(db, session, tree);
  if (upsertedCount === 1) await fencesOf(db).deleteOne({ _id }, { session });
  const fence = await fencesOf(db).findOne({ _id }, { session, projection: { erasedAt: 1 } });
  return fence?.erasedAt != null;
}
