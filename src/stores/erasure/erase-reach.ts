import { DataKey, ErasureKind, type DataMapCollection, type ErasureTarget } from "@agboss/core";
import type { Db, Document, Filter } from "mongodb";
import { Collections } from "../../connection/collections.js";

/**
 * Which documents of a collection an erasure of a scope selects (agbossjs/agboss#1471, D139): every key the collection
 * and the scope share, any one of them reaching a document — compared exactly, byte for byte, never by a pattern or a
 * prefix. The keys a collection lacks are reached through its parents: its thread, its root, or any execution of a
 * tree (the roots and threads the lease store's fence documents resolve; the executions are the ids those roots claimed).
 */

export interface Reach {
  readonly roots: readonly string[];
  /** The threads the owner's records say it holds (an owner's scope only): what a claim on a fence document never widens. */
  readonly threads: readonly string[];
  readonly executions: readonly string[];
}

/**
 * The threads an owner provably holds (the core's `thread_owners`): the thread documents that name it as their owner, and
 * the threads of the fence documents its claims wrote — never a thread another collection's document merely names, so a
 * document that claims an owner and a thread of another owner never makes that thread erasable.
 */
async function ownedThreadsOf(db: Db, tenantId: string, ownerId: string): Promise<string[]> {
  const records: unknown[] = await db
    .collection(Collections.Threads)
    .distinct("threadId", { tenantId, owner: ownerId });
  const claims: unknown[] = await db
    .collection(Collections.TreeFences)
    .distinct("threadId", { tenantId, ownerId });
  return [...records, ...claims].filter(
    (one): one is string => typeof one === "string" && one !== "",
  );
}

/** The roots, threads and executions a scope reaches. */
export async function reachOf(db: Db, target: ErasureTarget): Promise<Reach> {
  const { roots } = await target.keys();
  const owned =
    target.scope.kind === ErasureKind.Owner
      ? await ownedThreadsOf(db, target.scope.tenantId, target.scope.ownerId)
      : [];
  const ids =
    roots.length === 0
      ? []
      : await db
          .collection<{ _id: string; tenantId: string; rootExecutionId?: string }>(
            Collections.ExecutionIds,
          )
          .distinct("_id", {
            tenantId: target.scope.tenantId,
            rootExecutionId: { $in: [...roots] },
          });
  return {
    roots,
    threads: [...new Set(owned)],
    executions: [...new Set([...roots, ...ids])],
  };
}

/** The clause of the scope's own key, when the collection carries it. */
function ownClauseOf(keys: DataMapCollection["keys"], scope: ErasureTarget["scope"]): Document[] {
  const tenant = keys[DataKey.Tenant];
  const owner = keys[DataKey.Owner];
  const thread = keys[DataKey.Thread];
  if (scope.kind === ErasureKind.Tenant && tenant !== undefined)
    return [{ [tenant]: scope.tenantId }];
  if (scope.kind === ErasureKind.Owner && owner !== undefined) return [{ [owner]: scope.ownerId }];
  if (scope.kind === ErasureKind.Thread && thread !== undefined)
    return [{ [thread]: scope.threadId }];
  return [];
}

/** The documents of the owner's threads; where the collection has an owner key, only those owned by the owner or by nobody. */
function ownedThreadClause(
  keys: DataMapCollection["keys"],
  ownerId: string,
  thread: string,
  reach: Reach,
): Document {
  const inThreads = { [thread]: { $in: [...reach.threads] } };
  const owner = keys[DataKey.Owner];
  return owner === undefined
    ? inThreads
    : { $and: [inThreads, { [owner]: { $in: [ownerId, null, ""] } }] };
}

/** The clauses through the keys a collection reaches the scope by: its threads, its roots, the executions of its trees. */
function reachClausesOf(
  keys: DataMapCollection["keys"],
  scope: ErasureTarget["scope"],
  reach: Reach,
): Document[] {
  const thread = keys[DataKey.Thread];
  const root = keys[DataKey.Root];
  const execution = keys[DataKey.Execution];
  return [
    // an owner's threads (above): the documents of one that carry no owner (the field may be empty) go with it; one that names
    // ANOTHER owner never does, whatever thread it claims
    ...(scope.kind === ErasureKind.Owner && thread !== undefined
      ? [ownedThreadClause(keys, scope.ownerId, thread, reach)]
      : []),
    ...(root === undefined ? [] : [{ [root]: { $in: [...reach.roots] } }]),
    ...(execution === undefined ? [] : [{ [execution]: { $in: [...reach.executions] } }]),
  ];
}

/** The filter of the scope's documents of a collection: its tenant too when it has one; `undefined` when no key reaches it. */
export function filterOf(
  collection: DataMapCollection,
  target: ErasureTarget,
  reach: Reach,
): Filter<Document> | undefined {
  const { scope } = target;
  const own = ownClauseOf(collection.keys, scope);
  // a tenant's own key selects the whole collection
  if (scope.kind === ErasureKind.Tenant && own.length === 1) return own[0];
  const clauses = [...own, ...reachClausesOf(collection.keys, scope, reach)];
  if (clauses.length === 0) return undefined;
  const tenantField = collection.keys[DataKey.Tenant];
  const selected: Document = clauses.length === 1 ? { ...clauses[0] } : { $or: clauses };
  return tenantField === undefined
    ? selected
    : { $and: [{ [tenantField]: scope.tenantId }, selected] };
}
