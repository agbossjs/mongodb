import type { PauseRecord } from "@agboss/core";
import { assertPauseInstants } from "@agboss/core/stores";
import type { ClientSession, Db } from "mongodb";
import { Collections } from "../../connection/collections.js";
import { DUPLICATE_KEY, hasCode } from "../keys.js";
import { nextSequence } from "../sequence.js";
import {
  fieldsOf,
  listingFieldsOf,
  pauseIdOf,
  pauseOfDocument,
  type PauseDocument,
} from "./pause-documents.js";
import { recordTextOf } from "./pause-poll-fields.js";

/** `pause` inserted as a new document of the pauses (#946: a reassignment's replacement), in `session`. */
export async function insertPause(
  db: Db,
  session: ClientSession,
  pause: PauseRecord,
): Promise<void> {
  // before the sequence is drawn: a refused pause leaves no trace, not even a gap in the numbers
  assertPauseInstants(pause);
  const document: PauseDocument = {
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
  await db.collection<PauseDocument>(Collections.Pauses).insertOne(document, { session });
}

/** The pause of the step in its tenant's tree when one exists, else `pause` saved — one upsert, then a read. */
export async function findOrCreatePause(db: Db, pause: PauseRecord): Promise<PauseRecord> {
  assertPauseInstants(pause);
  const pauses = db.collection<PauseDocument>(Collections.Pauses);
  const step = {
    tenantId: pause.tenantId,
    rootExecutionId: pause.rootExecutionId,
    stepKey: pause.stepKey,
  };
  const document: PauseDocument = {
    _id: pauseIdOf(pause.tenantId, pause.pauseId),
    ...step,
    pauseId: pause.pauseId,
    seq: await nextSequence(db, Collections.Pauses),
    target: pause.target,
    record: recordTextOf(pause),
    ...fieldsOf(pause),
    ...listingFieldsOf(pause),
  };
  try {
    await pauses.updateOne(step, { $setOnInsert: document }, { upsert: true });
  } catch (error) {
    // another instance made the step's pause at the same time: it is the one read below
    if (!hasCode(error, DUPLICATE_KEY)) throw error;
  }
  return pauseOfDocument(await pauses.findOne(step));
}
