import type { PauseRecord } from "@agboss/core";
import {
  assertValidInstant,
  reassignChange,
  type PauseReassignmentChange,
  type PauseRecipients,
  type PlannedNotice,
} from "@agboss/core/stores";
import type { Collection } from "mongodb";
import type { MongoConnection } from "../../connection/mongodb-connection.js";
import type { MongoTransaction } from "../../connection/transaction.js";
import {
  pauseIdOf,
  pauseOfDocument,
  keptPause,
  writtenFieldsOf,
  type PauseDocument,
} from "./pause-documents.js";
import { guardedUpdate } from "./pause-actors.js";
import { insertPause } from "./pause-inserts.js";
import type { PauseGuards } from "./pause-guards.js";

/** What a transaction of the pause store needs of it: its connection, collection, guards and notice writer. */
export interface PauseParts {
  readonly connection: MongoConnection;
  readonly pauses: Collection<PauseDocument>;
  readonly guards: PauseGuards;
  readonly appendNotices: (
    transaction: MongoTransaction,
    pause: PauseRecord,
    notices: readonly PlannedNotice[],
  ) => Promise<void>;
}

/**
 * One transaction (#946): the old pause read, its replacement planned (the core's `reassignChange`), the old pause closed by the
 * compare-and-set of an answer's — pending, its deadline after `at` in the filter — and the
 * replacement inserted with the old pause's `closed` notice. Of two racing reassignments, or a
 * reassignment and an answer, one writes the old pause and the other's write conflicts, runs again
 * and finds it closed: `undefined`. The replacement's step key is read from the tree's step keys in
 * the same snapshot, and a pause another transaction inserts under the same key conflicts too.
 */
export function reassignIn(
  parts: PauseParts,
  target: { readonly tenantId: string; readonly pauseId: string },
  replacement: PauseReassignmentChange,
  at: Date,
  recipients: PauseRecipients,
): Promise<PauseRecord | undefined> {
  const { tenantId, pauseId } = target;
  return parts.connection.inTransaction(async (transaction) => {
    // refused whether or not the pause exists (the core's rule refuses the same times once it plans)
    assertValidInstant(at, "at");
    assertValidInstant(replacement.due?.expiresAt, "due.expiresAt");
    assertValidInstant(replacement.due?.remindAt, "due.remindAt");
    assertValidInstant(replacement.timeout?.expiresAt, "timeout.expiresAt");
    assertValidInstant(replacement.timeout?.remindAt, "timeout.remindAt");
    const { db, session } = transaction;
    const _id = pauseIdOf(tenantId, pauseId);
    const found = await parts.pauses.findOne({ _id }, { session });
    if (found === null) return undefined;
    const before = pauseOfDocument(found);
    const siblings = await parts.pauses
      .find({ tenantId, rootExecutionId: before.rootExecutionId }, { session })
      .project<{ stepKey: string }>({ stepKey: 1 })
      .toArray();
    const taken = new Set(siblings.map((one) => one.stepKey));
    const change = reassignChange(before, replacement, taken, at, recipients);
    if (change === undefined) return undefined;
    // the assignees a reassignment in place sets are actors: guarded, and named in `actorIds` (#1471)
    const update = await guardedUpdate(
      db,
      session,
      tenantId,
      found,
      writtenFieldsOf(before, change.pause),
    );
    const written = await parts.pauses.updateOne(
      { _id, ...(replacement.due === undefined ? parts.guards.open(at) : parts.guards.due(at)) },
      update,
      { session },
    );
    if (written.matchedCount === 0) return undefined;
    await parts.appendNotices(transaction, change.pause, change.notices);
    // in place: the changed pause itself, as kept; otherwise the replacement is inserted, and read back as kept
    if (change.inserted === undefined) return keptPause(parts.pauses, _id, session);
    await insertPause(db, session, change.inserted);
    return keptPause(parts.pauses, pauseIdOf(tenantId, change.inserted.pauseId), session);
  });
}
