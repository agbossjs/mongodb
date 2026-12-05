import {
  DataKey,
  ErasureKind,
  type DataMap,
  type DataMapCollection,
  type ErasureTarget,
} from "@agboss/core";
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
  readonly threads: readonly string[];
  readonly executions: readonly string[];
}

/**
 * The threads a collection of the map that holds tenant, owner and thread ties to an owner (a thread's `owner`, a task's
 * `ownerId`, with its context): read once before anything is deleted.
 */
async function ownedThreadsOf(
  db: Db,
  map: DataMap,
  tenantId: string,
  ownerId: string,
): Promise<string[]> {
  const found = await Promise.all(
    Object.entries(map.collections).flatMap(([name, { keys }]) => {
      const tenant = keys[DataKey.Tenant];
      const owner = keys[DataKey.Owner];
      const thread = keys[DataKey.Thread];
      if (tenant === undefined || owner === undefined || thread === undefined) return [];
      return [db.collection(name).distinct(thread, { [tenant]: tenantId, [owner]: ownerId })];
    }),
  );
  return found.flat().filter((one): one is string => typeof one === "string");
}

/** The roots, threads and executions a scope reaches. */
export async function reachOf(db: Db, map: DataMap, target: ErasureTarget): Promise<Reach> {
  const { roots, threads } = await target.keys();
  const owned =
    target.scope.kind === ErasureKind.Owner
      ? await ownedThreadsOf(db, map, target.scope.tenantId, target.scope.ownerId)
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
    threads: [...new Set([...threads, ...owned])],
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
    // a collection that carries the owner is selected by it, never by a thread id another claim named
    ...(scope.kind === ErasureKind.Owner &&
    thread !== undefined &&
    keys[DataKey.Owner] === undefined
      ? [{ [thread]: { $in: [...reach.threads] } }]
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
