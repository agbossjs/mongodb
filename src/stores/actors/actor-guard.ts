import {
  ActorGuard,
  ActorKeyMismatchError,
  ActorKeyMissingError,
  actorIdsOf,
  type ActorShape,
  type RewriteBook,
} from "@agboss/core/stores";
import type { ActorKeyring } from "@agboss/core";
import type { ClientSession, Db } from "mongodb";
import { Collections } from "../../connection/collections.js";
import type { MongoConnection } from "../../connection/mongodb-connection.js";

/**
 * The write guard of the actor-bearing stores on MongoDB (agbossjs/agboss#1471, decision 118): a write that still names an
 * anonymised actor — a run in flight, a retry — never puts the raw id back. The rewrites of the tenant are read in the
 * write's own transaction (a snapshot), for the ids the value names only, and the core's `ActorGuard` maps the value over
 * them: the same rule as the SQLite stores' guard. A tenant that has no rewrite is never hashed for.
 */

/** The key ring each database handle's stores work under (bound when the application starts; read at each write). */
const rings = new WeakMap<Db, ActorKeyring>();

/** Binds (or, with `undefined`, unbinds) the key the write guard of the stores on `connection` works under. */
export function bindActorRing(connection: MongoConnection, ring: ActorKeyring | undefined): void {
  if (ring === undefined) rings.delete(connection.db);
  else rings.set(connection.db, ring);
}

/** The key ring bound for `db`'s stores. */
export const actorRingOf = (db: Db): ActorKeyring | undefined => rings.get(db);

/** What a rewrite document keeps for the guard. */
interface RewriteFields {
  readonly lookupHash: string;
  readonly pseudonym: string;
  readonly anonymiseOrgId: boolean;
}

/** `value` of a stored shape with every anonymised actor of the tenant replaced; the same value when there is none. */
export async function guardedActors<TValue>(
  scope: { readonly db: Db; readonly session?: ClientSession | undefined },
  tenantId: string,
  shape: ActorShape,
  value: TValue,
): Promise<TValue> {
  const { db, session } = scope;
  const rewrites = db.collection<RewriteFields & { tenantId: string; keyChecks: string[] }>(
    Collections.ActorRewrites,
  );
  const any = await rewrites.findOne({ tenantId }, { session, projection: { _id: 1 } });
  if (any === null) return value;
  const ring = rings.get(db);
  if (ring === undefined) throw new ActorKeyMissingError();
  const unreadable = await rewrites.findOne(
    { tenantId, keyChecks: { $nin: [...ring.keyChecks()] } },
    { session, projection: { _id: 1 } },
  );
  if (unreadable !== null) throw new ActorKeyMismatchError();
  const hashes = actorIdsOf(shape, value).flatMap((id) => ring.lookupHashesOf(tenantId, id));
  if (hashes.length === 0) return value;
  const found = await rewrites
    .find({ tenantId, lookupHash: { $in: hashes } }, { session })
    .toArray();
  const byHash = new Map(found.map((one) => [one.lookupHash, one]));
  const book: RewriteBook = {
    hasAny: () => true,
    hasUnreadable: () => false,
    // the current key's hash first, then the previous one's
    rewriteOf: (_tenant, lookups) => {
      const row = lookups.map((hash) => byHash.get(hash)).find((one) => one !== undefined);
      return row === undefined
        ? undefined
        : { pseudonym: row.pseudonym, anonymiseOrgId: row.anonymiseOrgId };
    },
  };
  return new ActorGuard(book, () => ring).value(tenantId, shape, value);
}

/** The JSON text of a value of `shape`, guarded; the ids it names (after the guard) beside it. */
export async function guardedJson(
  scope: { readonly db: Db; readonly session?: ClientSession | undefined },
  tenantId: string,
  shape: ActorShape,
  text: string,
): Promise<{ readonly text: string; readonly ids: readonly string[] }> {
  const parsed = JSON.parse(text) as unknown;
  const guarded = await guardedActors(scope, tenantId, shape, parsed);
  // a value no rewrite touched keeps its text as it was written
  return {
    text: guarded === parsed ? text : JSON.stringify(guarded),
    ids: actorIdsOf(shape, guarded),
  };
}
