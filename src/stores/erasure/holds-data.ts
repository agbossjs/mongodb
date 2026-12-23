import { DataKey, ErasureAction, type DataMap } from "@agboss/core";
import type { Db, Document } from "mongodb";

/**
 * Whether a store still holds data of an ended tree (agbossjs/agboss#1689, decision C): the question the GC of the trees' fence
 * rows asks every store an erasure reaches. Answered from the store's data map, by the same keys its erasure selects by: one
 * `findOne` per collection the erasure acts on (never a `Keep` one), for a row of the tree's tenant whose `Root` key is the tree's
 * root, whose `Execution` key is one of its executions, or — asked with a thread — whose `Thread` key is that thread. Written
 * against the probe's shape (`holdsDataOf(tree)`) so a store answers it before the core that asks is the pinned one.
 */

/** The tree a store is asked about. */
export interface ProbedTree {
  readonly tenantId: string;
  readonly rootExecutionId: string;
  readonly executionIds: readonly string[];
  readonly threadId?: string | undefined;
}

/** The filter of the rows of `keys` that belong to the tree; `undefined` when the collection has no key the tree reaches. */
function filterOf(
  keys: DataMap["collections"][string]["keys"],
  tree: ProbedTree,
): Document | undefined {
  const { [DataKey.Tenant]: tenant, [DataKey.Root]: root, [DataKey.Execution]: execution } = keys;
  const thread = keys[DataKey.Thread];
  const branches: Document[] = [
    ...(root === undefined ? [] : [{ [root]: tree.rootExecutionId }]),
    ...(execution === undefined
      ? []
      : [{ [execution]: { $in: [...new Set([tree.rootExecutionId, ...tree.executionIds])] } }]),
    ...(thread === undefined || tree.threadId === undefined ? [] : [{ [thread]: tree.threadId }]),
  ];
  if (branches.length === 0) return undefined;
  return { ...(tenant === undefined ? {} : { [tenant]: tree.tenantId }), $or: branches };
}

/** Whether any collection of `map` that an erasure acts on holds a row of the tree. */
export async function holdsDataByMap(db: Db, map: DataMap, tree: ProbedTree): Promise<boolean> {
  for (const [name, collection] of Object.entries(map.collections)) {
    if (collection.erasure === ErasureAction.Keep) continue;
    const filter = filterOf(collection.keys, tree);
    if (filter === undefined) continue;
    if ((await db.collection(name).findOne(filter, { projection: { _id: 1 } })) !== null)
      return true;
  }
  return false;
}
