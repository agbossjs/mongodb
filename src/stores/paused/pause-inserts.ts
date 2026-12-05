import type { PauseRecord } from "@agboss/core";
import { assertPauseInstants } from "@agboss/core/stores";
import type { ClientSession, Db } from "mongodb";
import { Collections } from "../../connection/collections.js";
import type { MongoConnection } from "../../connection/mongodb-connection.js";
import { assertNotErased } from "../erasure/erasure-guard.js";
import { DUPLICATE_KEY, hasCode } from "../keys.js";
import { nextSequence } from "../sequence.js";
import {
  fieldsOf,
  listingFieldsOf,
  pauseIdOf,
  pauseOfDocument,
  type PauseDocument,
} from "./pause-documents.js";
import { withGuardedActors } from "./pause-actors.js";
import { recordTextOf } from "./pause-poll-fields.js";

/** `pause` inserted as a new document of the pauses (#946: a reassignment's replacement), in `session`. */
export async function insertPause(
  db: Db,
  session: ClientSession,
  pause: PauseRecord,
): Promise<void> {
  // before the sequence is drawn: a refused pause leaves no trace, not even a gap in the numbers
  assertPauseInstants(pause);
  const plain: PauseDocument = {
    _id: pauseIdOf(pause.tenantId, pause.pauseId),
    tenantId: pause.tenantId,
    rootExecutionId: pause.rootExecutionId,
    stepKey: pause.stepKey,
    pauseId: pause.pauseId,
    seq: await nextSequence(db, Collections.Pauses),
    target: pause.target,
    record: recordTextOf(pause),
    ...fieldsOf(pause),
    ...listingFieldsOf(pause),
    ...(pause.reassignedFrom === undefined
      ? {}
      : { reassignedFrom: pause.reassignedFrom, askedAt: pause.askedAt }),
  };
  const document = await withGuardedActors({ db, session }, plain);
  await db.collection<PauseDocument>(Collections.Pauses).insertOne(document, { session });
}

/**
 * The pause of the step in its tenant's tree when one exists, else `pause` saved — one upsert, then a read, in one
 * transaction with the erased check (#1471, D25): a tree an erasure took opens no pause. Of two instances that open
 * the same step at once the loser's insert is a duplicate key, which aborts its transaction; it runs again and reads
 * the winner's pause.
 */
export async function findOrCreatePause(
  connection: MongoConnection,
  pause: PauseRecord,
): Promise<PauseRecord> {
  assertPauseInstants(pause);
  const step = {
    tenantId: pause.tenantId,
    rootExecutionId: pause.rootExecutionId,
    stepKey: pause.stepKey,
  };
  const plain: PauseDocument = {
    _id: pauseIdOf(pause.tenantId, pause.pauseId),
    ...step,
    pauseId: pause.pauseId,
    seq: await nextSequence(connection.db, Collections.Pauses),
    target: pause.target,
    record: recordTextOf(pause),
    ...fieldsOf(pause),
    ...listingFieldsOf(pause),
  };
  const open = (): Promise<PauseRecord> =>
    connection.inTransaction(async ({ db, session }) => {
      await assertNotErased(db, session, step, "openPause");
      const pauses = db.collection<PauseDocument>(Collections.Pauses);
      const document = await withGuardedActors({ db, session }, plain);
      await pauses.updateOne(step, { $setOnInsert: document }, { upsert: true, session });
      return pauseOfDocument(await pauses.findOne(step, { session }));
    });
  try {
    return await open();
  } catch (error) {
    // another instance made the step's pause at the same time: the second run reads it
    if (!hasCode(error, DUPLICATE_KEY)) throw error;
    return open();
  }
}
