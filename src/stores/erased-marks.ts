import { erasedFencedOf } from "@agboss/core/stores";
import type { ExecutionError } from "@agboss/core";
import type { ClientSession, Db } from "mongodb";
import { DUPLICATE_KEY, hasCode, treeIdOf } from "./keys.js";
import { fencesOf, type Tree } from "./tree-fence.js";

/**
 * The tombstone rule of a tree's marks on MongoDB (agbossjs/agboss#1604, #1471 decision 25): once `markErased` set the
 * fence document's `erasedAt`, no mark lands on it — `requestPause`, `requestCancel`, `requestStop`, `unpause`,
 * `raiseFrameworkHold`, `latchHoldLift`, `clearFrameworkHold`, `clearSteer` refuse with `ExecutionError.Erased`, nothing
 * written (no mark, no reason, no status-history document).
 *
 * - A mark's own write carries `erasedAt: null` in its filter (`NOT_ERASED`: absent or `null`), so the check and the write
 *   are one atomic command: `markErased` lands before it (no match) or after it (the mark is there, and `markErased` keeps
 *   none of a person's data: the reason, the directive and the hold are cleared by it).
 * - What tells a refusal from a first write: an upsert that matched nothing tries to insert the document's `_id`, which is
 *   there — a duplicate key; a conditional update matches nothing. Then the document is read: erased → the refusal. A
 *   duplicate key of a document that is not erased is a concurrent first write that inserted it meanwhile: the mark runs
 *   again, once, and matches it.
 * - In a transaction (a mark with its history document) the document is read first, in the transaction's snapshot: a
 *   `markErased` committed after the snapshot conflicts with the mark's write and the transaction runs again on a snapshot
 *   that holds it. (An upsert that does not match in a transaction would abort it on its duplicate key.)
 */

/** The filter part every mark's write carries: the document is not erased (`erasedAt` absent or `null`). */
export const NOT_ERASED = { erasedAt: null } as const;

/** The refusal of `writer`'s mark: `ExecutionError.Erased`, naming the tree and the writer, never a value (the core's `erasedWriteOf`). */
export const erasedWriteOf = (tree: Tree, writer: string): ExecutionError.Erased =>
  erasedFencedOf({
    scopeKey: "write",
    tenantId: tree.tenantId,
    leaseExecutionId: tree.rootExecutionId,
    rootExecutionId: tree.rootExecutionId,
    token: 0,
    name: writer,
  });

/** Where a mark runs: the database, and its transaction's session when it has one. */
interface Scope {
  readonly db: Db;
  readonly session?: ClientSession | undefined;
}

/** Throws `writer`'s refusal when the tree's fence document is erased; read in the scope's session. */
export async function refusedIfErased(scope: Scope, tree: Tree, writer: string): Promise<void> {
  const erased = await fencesOf(scope.db).findOne(
    { _id: treeIdOf(tree.tenantId, tree.rootExecutionId), erasedAt: { $ne: null } },
    // no session outside a transaction: the driver reads `session: undefined` as none
    { session: scope.session },
  );
  if (erased !== null) throw erasedWriteOf(tree, writer);
}

/** In a transaction, the refusal first, in its snapshot; outside one, nothing: the write's filter is the check. */
export async function refusedFirstIn(scope: Scope, tree: Tree, writer: string): Promise<void> {
  if (scope.session !== undefined) await refusedIfErased(scope, tree, writer);
}

/**
 * Runs an upserting mark whose filter carries `NOT_ERASED`: a duplicate key is the document there and not matched — erased
 * (the refusal) or inserted by a concurrent first write (run once more, when it matches).
 */
export async function upsertedUnlessErased<T>(
  scope: Scope,
  tree: Tree,
  writer: string,
  write: () => Promise<T>,
): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (!hasCode(error, DUPLICATE_KEY)) throw error;
    await refusedIfErased(scope, tree, writer);
    return write();
  }
}
