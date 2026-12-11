import {
  DataKey,
  DataKind,
  ErasureAction,
  type DataMap,
  type DataMapCollection,
  type ErasureTarget,
  type StoreErasure,
} from "@agboss/core";
import type { Document, Filter } from "mongodb";
import type { MongoConnection } from "../../connection/mongodb-connection.js";
import { CHILDREN, erasedWithChildren, type ChildLink } from "./erase-children.js";
import { filterOf, reachOf, type Reach } from "./erase-reach.js";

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

/** The fields of the collection that hold a payload: what a tombstone or a clear nulls. */
const payloadFieldsOf = (collection: DataMapCollection): string[] =>
  Object.entries(collection.columns)
    .filter(([, kind]) => kind === DataKind.Payload)
    .map(([name]) => name);

/** What an erasure did, per action. */
interface Outcome {
  readonly erased: Record<string, number>;
  readonly tombstoned: Record<string, number>;
  readonly cleared: Record<string, number>;
}

/** The collections of the map that hang on `parent`. */
const childrenOf = (map: DataMap, parent: string): ReadonlyMap<string, ChildLink> =>
  new Map(
    Object.entries(CHILDREN).filter(
      ([name, link]) => link.parent === parent && name in map.collections,
    ),
  );

/** Whether `name` hangs on a parent the map has and the scope reaches: it is selected through it. */
function selectedViaParent(
  map: DataMap,
  name: string,
  target: ErasureTarget,
  reach: Reach,
): boolean {
  const link = CHILDREN[name];
  const parent = link === undefined ? undefined : map.collections[link.parent];
  return parent !== undefined && filterOf(parent, target, reach) !== undefined;
}

/** The collections that say which threads an owner holds go last: a crash after them would lose the way to the rest. */
function inOrderOf(map: DataMap): [string, DataMapCollection][] {
  const holdsThreads = (keys: DataMapCollection["keys"]): number =>
    Number(keys[DataKey.Owner] !== undefined && keys[DataKey.Thread] !== undefined);
  return Object.entries(map.collections).sort(
    ([, a], [, b]) => holdsThreads(a.keys) - holdsThreads(b.keys),
  );
}

/** One collection's action on the documents `filter` selects. */
async function applied(
  connection: MongoConnection,
  map: DataMap,
  name: string,
  collection: DataMapCollection,
  filter: Filter<Document>,
  outcome: Outcome,
): Promise<void> {
  const documents = connection.db.collection(name);
  if (collection.erasure === ErasureAction.Delete) {
    const children = childrenOf(map, name);
    // a parent never goes alone: its children go in the same transaction, or are left with no way to be found
    if (children.size > 0) {
      outcome.erased[name] ??= 0;
      await erasedWithChildren(connection, name, filter, children, outcome.erased);
      return;
    }
    const own = (await documents.deleteMany(filter)).deletedCount;
    outcome.erased[name] = (outcome.erased[name] ?? 0) + own;
    return;
  }
  const nulled = Object.fromEntries(payloadFieldsOf(collection).map((field) => [field, null]));
  const changed = (await documents.updateMany(filter, { $set: nulled })).modifiedCount;
  if (collection.erasure === ErasureAction.PayloadTombstone) outcome.tombstoned[name] = changed;
  else outcome.cleared[name] = changed;
}

/**
 * Executes the map's erasure for the target; what was deleted, tombstoned and cleared per collection. A child collection
 * goes with the parent documents the scope selects (`erasedWithChildren`), and by its own keys too when it has the scope's.
 */
export async function erasedByMap(
  connection: MongoConnection,
  map: DataMap,
  target: ErasureTarget,
): Promise<StoreErasure> {
  const outcome: Outcome = { erased: {}, tombstoned: {}, cleared: {} };
  const notSelected: string[] = [];
  const reach = await reachOf(connection.db, target);
  for (const [name, collection] of inOrderOf(map)) {
    if (collection.erasure === ErasureAction.Keep) continue;
    const filter = filterOf(collection, target, reach);
    if (filter !== undefined) await applied(connection, map, name, collection, filter, outcome);
    // no key of the scope reaches it: it goes with its parent's documents when it has one the scope reaches
    else if (!selectedViaParent(map, name, target, reach)) notSelected.push(name);
    else if (collection.erasure === ErasureAction.Delete) outcome.erased[name] ??= 0;
  }
  return { ...outcome, notSelected };
}

/** The store's `eraseData` over its map: `readonly eraseData = erasingBy(() => this.connection, MAP)`. */
export const erasingBy =
  (connection: () => MongoConnection, map: DataMap) =>
  (target: ErasureTarget): Promise<StoreErasure> =>
    erasedByMap(connection(), map, target);
