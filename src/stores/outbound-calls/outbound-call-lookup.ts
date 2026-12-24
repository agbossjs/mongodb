import { EffectErasedError } from "@agboss/core";
import type { EffectKey } from "@agboss/core/stores";
import type { ClientSession, Collection } from "mongodb";
import type { MongoTransaction } from "../../connection/transaction.js";
import { lockKeys } from "../fence.js";
import { idsOf } from "../key-entry.js";
import { idOf } from "../keys.js";
import { isErasedCall, type OutboundCallDocument } from "./outbound-call-documents.js";

/**
 * The document of `key`: by its step, or by its tenant, name and business key — and after a
 * rotation of the idempotency secret (agbossjs/agboss#1317d) by the digest the previous secret made
 * of that business key. `null` when there is none; an erased one is refused with `EffectErasedError`.
 */
export async function foundOf(
  calls: Collection<OutboundCallDocument>,
  key: EffectKey,
  session: ClientSession,
): Promise<OutboundCallDocument | null> {
  for (const _id of idsOf(key)) {
    const found = await calls.findOne({ _id }, { session });
    if (found === null) continue;
    // an erased call keeps its key and no record: refused before any comparison (agbossjs/agboss#1471)
    if (isErasedCall(found)) throw new EffectErasedError();
    return found;
  }
  return null;
}

/**
 * Whether the call of `key` is already recorded under the previous secret's digest (agbossjs/agboss#1628), erased or not:
 * read after a lock on both of its identities, so of two instances that write under different secrets one saves and the
 * other's transaction runs again and finds it. A key with one identity takes no lock: the upsert on its `_id` decides
 * alone. The locks are a call's own, never an effect's, and `now` is their expiry: the next retention removes them.
 */
export async function isRecordedBefore(
  { db, session }: MongoTransaction,
  calls: Collection<OutboundCallDocument>,
  key: EffectKey,
  now: Date,
): Promise<boolean> {
  const ids = idsOf(key);
  const [, previous] = ids;
  if (previous === undefined) return false;
  await lockKeys(
    db,
    session,
    ids.map((id) => idOf("call", id)),
    { now, expiresAt: now },
  );
  return (await calls.findOne({ _id: previous }, { session, projection: { _id: 1 } })) !== null;
}
