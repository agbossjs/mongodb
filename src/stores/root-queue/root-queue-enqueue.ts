import type { EnqueueRootOutcome, QueuedRootExecution } from "@agboss/core";
import type { ClientSession, Collection, Db } from "mongodb";
import { Collections } from "../../connection/collections.js";
import type { MongoConnection } from "../../connection/mongodb-connection.js";
import { isErasedLeavingNone } from "../erasure/erasure-guard.js";
import { lockKeys } from "../fence.js";
import { DUPLICATE_KEY, hasCode, idOf, treeIdOf } from "../keys.js";
import { fencesOf } from "../tree-fence.js";
import { documentOf, rootOf, type RootDocument } from "./root-queue-documents.js";

/**
 * Saving a root into the queue (agbossjs/agboss#1614, ADR-0045): the erasure, replay and business-key checks and the insert, in one
 * transaction. The tree's fence document is written first (`isErasedLeavingNone`), so an erasure and this save cannot both commit; a
 * business key is unique per tenant by a partial unique index, so two saves of one key at once end in a duplicate key and the loser
 * runs again on the winner's row.
 */

const TRIES = 3;

const queueOf = (db: Db): Collection<RootDocument> =>
  db.collection<RootDocument>(Collections.RootExecutionQueue);

/** Whether a stored row's tree was erased: its fence says so. */
async function isStoredErased(
  db: Db,
  session: ClientSession,
  stored: QueuedRootExecution,
): Promise<boolean> {
  const fence = await fencesOf(db).findOne(
    { _id: treeIdOf(stored.tenantId, stored.executionId), erasedAt: { $ne: null } },
    { session, projection: { _id: 1 } },
  );
  return fence !== null;
}

/** What a live business key of a stored row says of the new root; `undefined` when none is live. Keys that ran out are cleared. */
async function keyedOutcome(
  db: Db,
  session: ClientSession,
  root: QueuedRootExecution,
  now: Date,
): Promise<EnqueueRootOutcome | undefined> {
  const digests = [root.idempotencyKeyDigest, root.previousKeyDigest].filter(
    (digest): digest is string => digest !== undefined,
  );
  if (digests.length === 0) return undefined;
  const rows = queueOf(db).find(
    { tenantId: root.tenantId, idempotencyKeyDigest: { $in: digests } },
    { session },
  );
  for await (const row of rows) {
    const stored = rootOf(row);
    const until = stored.idempotencyExpiresAt;
    if (until instanceof Date && until.getTime() <= now.getTime()) {
      // the key ran out: it replays nothing, and is free again
      await queueOf(db).updateOne(
        { _id: row._id },
        { $set: { idempotencyKeyDigest: null, fingerprint: null, idempotencyExpiresAt: null } },
        { session },
      );
      continue;
    }
    if (stored.erased === true || (await isStoredErased(db, session, stored)))
      return { kind: "erased" };
    const isSame =
      stored.fingerprint !== undefined &&
      (stored.fingerprint === root.fingerprint || stored.fingerprint === root.previousFingerprint);
    return isSame ? { kind: "replayed", row: stored } : { kind: "conflict" };
  }
  return undefined;
}

/**
 * While a secret is replaced (agbossjs/agboss#1628) the unique index orders the savers of one digest only: both digests of
 * the root's key are locked before they are looked up, so of two instances that write under different secrets one queues the
 * root and the other's transaction runs again and reads it. A key with one digest takes no lock; `now` is the locks' expiry.
 */
async function lockedKey(
  db: Db,
  session: ClientSession,
  root: QueuedRootExecution,
  now: Date,
): Promise<void> {
  const { tenantId, idempotencyKeyDigest: own, previousKeyDigest: previous } = root;
  if (own === undefined || previous === undefined || own === previous) return;
  const identities = [own, previous].map((digest) => idOf("root", tenantId, digest));
  await lockKeys(db, session, identities, { now, expiresAt: now });
}

/** `root` saved as `Queued` unless its tree was erased or it is a replay; run inside a transaction. */
async function savedIn(
  db: Db,
  session: ClientSession,
  root: QueuedRootExecution,
  now: Date,
): Promise<EnqueueRootOutcome> {
  if (
    await isErasedLeavingNone(db, session, {
      tenantId: root.tenantId,
      rootExecutionId: root.executionId,
    })
  )
    return { kind: "erased" };
  await lockedKey(db, session, root, now);
  const document = documentOf(root);
  const same = await queueOf(db).findOne({ _id: document._id }, { session });
  if (same !== null) {
    const stored = rootOf(same);
    return stored.erased === true ? { kind: "erased" } : { kind: "replayed", row: stored };
  }
  const outcome = await keyedOutcome(db, session, root, now);
  if (outcome !== undefined) return outcome;
  await queueOf(db).insertOne(document, { session });
  return { kind: "enqueued", row: rootOf(document) };
}

/** Saves `root`; a duplicate key (a concurrent save of the same root or business key) runs the checks again on what the winner wrote. */
export async function enqueuedRoot(
  connection: MongoConnection,
  root: QueuedRootExecution,
  now: Date,
): Promise<EnqueueRootOutcome> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await connection.inTransaction(({ db, session }) => savedIn(db, session, root, now));
    } catch (error) {
      if (!hasCode(error, DUPLICATE_KEY) || tries >= TRIES) throw error;
    }
  }
}
