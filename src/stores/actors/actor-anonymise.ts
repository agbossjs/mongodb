import type { ActorAnonymisation, ActorKeyring } from "@agboss/core";
import { anonymisingMap } from "@agboss/core/stores";
import type { Document } from "mongodb";
import type { MongoConnection } from "../../connection/mongodb-connection.js";
import { recordedRewrite } from "../erasure/erasure-actors.js";
import { mailboxIdOf } from "../paused/pause-mailboxes.js";
import { mergedMailbox } from "./mailbox-merge.js";
import { bindActorRing, touchedMarkers } from "./actor-guard.js";
import { HISTORY_ACTORS, PAUSE_ACTORS, RECORD_ACTORS, type ActorSpec } from "./actor-specs.js";

/**
 * A store's `anonymiseActor` on MongoDB (agbossjs/agboss#1471, decision 118): the rewrite is recorded first (so a write that
 * comes after never brings the id back), then the documents the `actorIds` index names are rewritten, one in a transaction
 * each — read again inside it, so a write racing it conflicts and runs again on the other's result — until none names the
 * raw id. When the organisation is asked for, the pseudonym is gone through once more (the raw id may be gone already).
 */

const BATCH = 200;

/** A document of the six collections: its `_id` is a text, the rest is read by the specs. */
type Doc = Document & { _id: string };

/** The documents a pass reads: of the tenant, naming `id`, after `after` (the pseudonym pass pages by `_id`). */
const batchOf = async (
  connection: MongoConnection,
  spec: ActorSpec,
  tenantId: string,
  id: string,
  after: string | undefined,
): Promise<Doc[]> =>
  connection.db
    .collection<Doc>(spec.collection)
    .find(
      { tenantId, actorIds: id, ...(after === undefined ? {} : { _id: { $gt: after } }) },
      { projection: { _id: 1 } },
    )
    .sort({ _id: 1 })
    .limit(BATCH)
    .toArray();

/** One document rewritten in its own transaction; whether it changed. */
async function rewrittenOne(
  connection: MongoConnection,
  spec: ActorSpec,
  _id: string,
  map: ReturnType<typeof anonymisingMap>,
): Promise<boolean> {
  return connection.inTransaction(async ({ db, session }) => {
    const collection = db.collection<Doc>(spec.collection);
    const found = await collection.findOne({ _id }, { session });
    if (found === null) return false;
    const { set } = spec.rewrite(found, map);
    if (Object.keys(set).length === 0) return false;
    const { recipient, ...rest } = set;
    if (recipient === undefined) {
      await collection.updateOne({ _id }, { $set: rest }, { session });
      return true;
    }
    // a mailbox is keyed by its recipient: it moves to its new key in the same transaction
    const moved = String(recipient);
    const target: Doc = {
      ...found,
      ...rest,
      recipient: moved,
      _id: mailboxIdOf(String(found.tenantId), String(found.pauseId), moved),
    };
    const existing = await collection.findOne({ _id: target._id }, { session });
    await collection.deleteOne({ _id }, { session });
    // the pseudonym's mailbox exists already (a write after the rewrite was recorded): the two become one
    if (existing === null) await collection.insertOne(target, { session });
    else
      await collection.replaceOne({ _id: target._id }, mergedMailbox(existing, target), {
        session,
      });
    return true;
  });
}

/** The rows of one collection rewritten for the request. */
async function anonymisedCollection(
  connection: MongoConnection,
  spec: ActorSpec,
  request: ActorAnonymisation,
  map: ReturnType<typeof anonymisingMap>,
): Promise<number> {
  const passes = [
    { id: request.actorId, drain: true },
    ...(request.rewrite.anonymiseOrgId ? [{ id: request.rewrite.pseudonym, drain: false }] : []),
  ];
  let rewritten = 0;
  for (const pass of passes) {
    let after: string | undefined;
    for (;;) {
      const batch = await batchOf(
        connection,
        spec,
        request.tenantId,
        pass.id,
        pass.drain ? undefined : after,
      );
      if (batch.length === 0) break;
      for (const one of batch)
        if ((await rewrittenOne(connection, spec, one._id, map)) && pass.drain) rewritten += 1;
      after = batch[batch.length - 1]?._id;
    }
  }
  return rewritten;
}

/** The store's `anonymiseActor` over its collections: the rows rewritten, by collection. Idempotent. */
export async function anonymisedIn(
  connection: MongoConnection,
  specs: readonly ActorSpec[],
  request: ActorAnonymisation,
): Promise<Readonly<Record<string, number>>> {
  await connection.inTransaction(async ({ db, session }) => {
    // the marker first: a guarded write that began before this commits conflicts with it and reads the rewrite (#1471)
    await touchedMarkers({ db, session }, request.tenantId, [request.actorId]);
    await recordedRewrite(
      db,
      session,
      request.tenantId,
      request.keyring.rewritesOf(request.tenantId, request.actorId, request.rewrite),
    );
  });
  const map = anonymisingMap(request.keyring, request.tenantId, {
    id: request.actorId,
    ...request.rewrite,
  });
  const counts: Record<string, number> = {};
  for (const spec of specs)
    counts[spec.collection] = await anonymisedCollection(connection, spec, request, map);
  return counts;
}

/** `bindActorKeyring` of a store on `connection`: the key its write guard works under. */
export const bindingActorKeyring =
  (connection: () => MongoConnection) =>
  (keyring: ActorKeyring | undefined): void => {
    bindActorRing(connection(), keyring);
  };

/** `anonymiseActor` of a store over its collections. */
export const anonymisingActors =
  (connection: () => MongoConnection, store: keyof typeof ACTOR_COLLECTIONS) =>
  (request: ActorAnonymisation): Promise<Readonly<Record<string, number>>> =>
    anonymisedIn(connection(), ACTOR_COLLECTIONS[store], request);

/** Why a store that binds the key may keep it: for `@AllowInProcessState`. */
export const ACTOR_KEY_REASON =
  "the actor write guard's key ring is bound by each process when its application starts (bindActorKeyring): a per-process key, never shared state; the rewrites it reads are in the database";

/** The collections each store anonymises (#1471), by the store's name in the file that holds it. */
export const ACTOR_COLLECTIONS = {
  history: HISTORY_ACTORS,
  pauses: PAUSE_ACTORS,
  records: RECORD_ACTORS,
} as const;
