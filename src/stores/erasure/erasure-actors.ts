import {
  ActorKeyMismatchError,
  ErasureKind,
  ErasureStatus,
  type ActorRewriteRecord,
} from "@agboss/core";
import type { ClientSession, Db } from "mongodb";
import { z } from "zod";
import { Collections } from "../../connection/collections.js";
import { idOf } from "../keys.js";
import type { JobDocument } from "./erasure-job-documents.js";

/**
 * The actor rewrite table on MongoDB (agbossjs/agboss#1471, decisions 61, 118, 122): `agboss_actor_rewrites`, one
 * document per `(tenant, lookupHash)` — the one-way hash of an actor's id under a key of the ring — carrying the
 * pseudonym the write guard replaces the actor with and the non-PII key checks of the keys the writer held. Never
 * the actor's id.
 */

interface RewriteDocument {
  _id: string;
  tenantId: string;
  lookupHash: string;
  pseudonym: string;
  anonymiseOrgId: boolean;
  keyChecks: string[];
}

const rewritesOf = (db: Db) => db.collection<RewriteDocument>(Collections.ActorRewrites);

const Stored = z.object({
  lookupHash: z.string(),
  pseudonym: z.string(),
  anonymiseOrgId: z.boolean(),
  keyChecks: z.array(z.string()),
});

/** The tenant's rewrite under any of the hashes (the key may have rotated), as the core's record. */
export async function rewriteById(
  db: Db,
  tenantId: string,
  lookupHashes: readonly string[],
): Promise<ActorRewriteRecord | undefined> {
  const found = await rewritesOf(db).findOne({ tenantId, lookupHash: { $in: [...lookupHashes] } });
  return found === null ? undefined : Stored.parse(found);
}

/**
 * Records an actor's rewrite under every key the writer holds: a pseudonym once given is kept, the organisation's
 * flag only ever rises, the key checks are the writer's latest. In the caller's transaction.
 */
export async function recordedRewrite(
  db: Db,
  session: ClientSession,
  tenantId: string,
  rewrites: readonly ActorRewriteRecord[],
): Promise<void> {
  for (const rewrite of rewrites)
    await rewritesOf(db).updateOne(
      { _id: idOf(tenantId, rewrite.lookupHash) },
      [
        {
          $set: {
            tenantId: { $literal: tenantId },
            lookupHash: { $literal: rewrite.lookupHash },
            pseudonym: { $ifNull: ["$pseudonym", { $literal: rewrite.pseudonym }] },
            anonymiseOrgId: {
              $or: [{ $ifNull: ["$anonymiseOrgId", false] }, rewrite.anonymiseOrgId],
            },
            keyChecks: { $literal: [...rewrite.keyChecks] },
          },
        },
      ],
      { upsert: true, session },
    );
}

/**
 * Fails closed (`ActorKeyMismatchError`) when the tenant has a rewrite none of whose key checks is among the
 * caller's: a rewrite this instance cannot look an actor up by must not be guarded blind.
 */
export async function assertReadable(
  db: Db,
  session: ClientSession,
  tenantId: string,
  keyChecks: readonly string[],
): Promise<void> {
  const unreadable = await rewritesOf(db).findOne(
    { tenantId, keyChecks: { $nin: [...keyChecks] } },
    { session, projection: { _id: 1 } },
  );
  if (unreadable !== null) throw new ActorKeyMismatchError();
}

/**
 * A tenant's erasure ends its unfinished actor jobs in the same transaction: their rewrites go with the tenant, and a
 * job left behind would keep the actor's sealed id for ever.
 */
export async function endedActorJobs(
  db: Db,
  session: ClientSession,
  tenantId: string,
): Promise<void> {
  await db.collection<JobDocument>(Collections.ErasureJobs).updateMany(
    {
      tenantId,
      kind: ErasureKind.Actor,
      status: { $nin: [ErasureStatus.Completed, ErasureStatus.Cancelled] },
    },
    {
      $set: { status: ErasureStatus.Completed, leaseUntil: 0, sealedActorId: null },
      $inc: { epoch: 1 },
    },
    { session },
  );
}
