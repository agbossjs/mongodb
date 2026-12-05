import {
  DataKey,
  DataKind,
  ErasureAction,
  ErasureKind,
  type DataMap,
  type DataMapCollection,
} from "@agboss/core";
import type { InMemoryA2ATaskRepository } from "@agboss/core/stores";
import type { Db, Document, Filter } from "mongodb";
import { Collections } from "../../connection/collections.js";

/**
 * A MongoDB store's erasure by its data map (agbossjs/agboss#1469, #1471, ADR-0037): for each collection the map
 * declares, the documents the scope's keys select — compared exactly, byte for byte (the simple collation), never by
 * a pattern or a prefix — are deleted, tombstoned (their `Payload` fields nulled, their key and mark kept) or have
 * their payload fields cleared; `Keep` collections hold no payload and are left. The keys a collection lacks are
 * reached through its parents (D139): its thread, its root, or any execution of a tree (the roots and threads the
 * lease store's fence documents resolve; the executions are the ids those roots claimed). A collection no key of the
 * scope reaches is reported in `notSelected`, never skipped silently. Every command is one conditional
 * multi-document write, safe to run again: a crashed erasure is resumed by the engine and finds what is left.
 */

/**
 * What the core hands an erasing store and takes back. TODO(core-export): `ErasureTarget` and `StoreErasure` of
 * `@agboss/core/stores`; derived from a core store's own `eraseData` until they are exported, so they cannot diverge.
 */
type ErasureTarget = Parameters<InMemoryA2ATaskRepository["eraseData"]>[0];
type StoreErasure = Awaited<ReturnType<InMemoryA2ATaskRepository["eraseData"]>>;

/** The fields of the collection that hold a payload: what a tombstone or a clear nulls. */
const payloadFieldsOf = (collection: DataMapCollection): string[] =>
  Object.entries(collection.columns)
    .filter(([, kind]) => kind === DataKind.Payload)
    .map(([name]) => name);

interface Reach {
  readonly roots: readonly string[];
  readonly threads: readonly string[];
  readonly executions: readonly string[];
}

/** The roots, threads and executions a scope reaches. */
async function reachOf(db: Db, target: ErasureTarget): Promise<Reach> {
  const { roots, threads } = await target.keys();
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
  return { roots, threads, executions: [...new Set([...roots, ...ids])] };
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
    ...(scope.kind === ErasureKind.Owner && thread !== undefined
      ? [{ [thread]: { $in: [...reach.threads] } }]
      : []),
    ...(root === undefined ? [] : [{ [root]: { $in: [...reach.roots] } }]),
    ...(execution === undefined ? [] : [{ [execution]: { $in: [...reach.executions] } }]),
  ];
}

/** The filter of the scope's documents of a collection: its tenant too when it has one; `undefined` when no key reaches it. */
function filterOf(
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

/** Executes the map's erasure for the target; what was deleted, tombstoned and cleared per collection. */
export async function erasedByMap(
  db: Db,
  map: DataMap,
  target: ErasureTarget,
): Promise<StoreErasure> {
  const erased: Record<string, number> = {};
  const tombstoned: Record<string, number> = {};
  const cleared: Record<string, number> = {};
  const notSelected: string[] = [];
  const reach = await reachOf(db, target);
  for (const [name, collection] of Object.entries(map.collections)) {
    if (collection.erasure === ErasureAction.Keep) continue;
    const filter = filterOf(collection, target, reach);
    if (filter === undefined) {
      notSelected.push(name);
      continue;
    }
    const documents = db.collection(name);
    if (collection.erasure === ErasureAction.Delete) {
      erased[name] = (await documents.deleteMany(filter)).deletedCount;
      continue;
    }
    const nulled = Object.fromEntries(payloadFieldsOf(collection).map((field) => [field, null]));
    const changed = (await documents.updateMany(filter, { $set: nulled })).modifiedCount;
    if (collection.erasure === ErasureAction.PayloadTombstone) tombstoned[name] = changed;
    else cleared[name] = changed;
  }
  return { erased, tombstoned, cleared, notSelected };
}

/** The store's `eraseData` over its map: `readonly eraseData = erasingBy(() => this.connection.db, MAP)`. */
export const erasingBy =
  (db: () => Db, map: DataMap) =>
  (target: ErasureTarget): Promise<StoreErasure> =>
    erasedByMap(db(), map, target);
