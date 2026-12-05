import { ActorShape, actorIdsOf } from "@agboss/core/stores";
import { PauseStatus, type ActorOpenPause } from "@agboss/core";
import type { ClientSession, Collection, Db, UpdateFilter } from "mongodb";
import { guardedActors, guardedJson } from "../actors/actor-guard.js";
import type { PauseDocument } from "./pause-documents.js";

/**
 * The actors of a pause's document (agbossjs/agboss#1471): its `record` (a `Pause`), the `answer` its `closing` holds (a
 * `PauseAnswer`) and its `assignees`, each guarded — an anonymised actor is never written back — and the ids they name
 * kept as `actorIds`, the multikey index an anonymisation finds the document by.
 */

/** The three places of a pause document that name actors. */
export interface PauseActorParts {
  readonly record: string;
  readonly closing: string | null;
  readonly assignees: readonly string[] | undefined;
}

/** The parts guarded, and the ids the whole names. */
export interface GuardedPauseParts extends PauseActorParts {
  readonly actorIds: string[];
}

const NO_ACTORS: readonly string[] = [];

/** `closing`'s JSON with its answer guarded: the text, and the ids of the answer. */
async function guardedClosing(
  scope: { readonly db: Db; readonly session?: ClientSession | undefined },
  tenantId: string,
  closing: string,
): Promise<{ readonly text: string; readonly ids: readonly string[] }> {
  const parsed = JSON.parse(closing) as Record<string, unknown>;
  if (typeof parsed !== "object" || !("answer" in parsed) || parsed.answer === undefined)
    return { text: closing, ids: NO_ACTORS };
  const answer = await guardedActors(scope, tenantId, ActorShape.PauseAnswer, parsed.answer);
  return {
    text: answer === parsed.answer ? closing : JSON.stringify({ ...parsed, answer }),
    ids: actorIdsOf(ActorShape.PauseAnswer, answer),
  };
}

/** The parts of a pause a write puts, guarded for the tenant, with the ids they name. */
export async function guardedPauseParts(
  scope: { readonly db: Db; readonly session?: ClientSession | undefined },
  tenantId: string,
  parts: PauseActorParts,
): Promise<GuardedPauseParts> {
  const record = await guardedJson(scope, tenantId, ActorShape.Pause, parts.record);
  const closing =
    parts.closing === null ? undefined : await guardedClosing(scope, tenantId, parts.closing);
  // the assignees are a list of ids, walked as a pause's `assignees`
  const assignees =
    parts.assignees === undefined
      ? undefined
      : (
          await guardedActors<{ assignees: string[] }>(scope, tenantId, ActorShape.Pause, {
            assignees: [...parts.assignees],
          })
        ).assignees;
  return {
    record: record.text,
    closing: closing === undefined ? null : closing.text,
    assignees,
    actorIds: [
      ...new Set([...record.ids, ...(closing?.ids ?? NO_ACTORS), ...(assignees ?? NO_ACTORS)]),
    ],
  };
}

/** `document` with its actor-bearing parts guarded and its `actorIds` set: what a new pause is stored as. */
export async function withGuardedActors(
  scope: { readonly db: Db; readonly session?: ClientSession | undefined },
  document: PauseDocument,
): Promise<PauseDocument> {
  const guarded = await guardedPauseParts(scope, document.tenantId, {
    record: document.record,
    closing: document.closing,
    assignees: document.assignees,
  });
  const rest: PauseDocument = { ...document };
  Reflect.deleteProperty(rest, "assignees");
  return {
    ...rest,
    record: guarded.record,
    closing: guarded.closing,
    ...(guarded.assignees === undefined ? {} : { assignees: [...guarded.assignees] }),
    actorIds: guarded.actorIds,
  };
}

/**
 * `update` of a pause (what `writtenFieldsOf` makes) with the actor-bearing fields it sets guarded and `actorIds` set to
 * the ids of the document after it: the fields the update leaves are the stored ones (`stored`).
 */
export async function guardedUpdate(
  db: Db,
  session: ClientSession,
  tenantId: string,
  stored: PauseDocument,
  update: UpdateFilter<PauseDocument>,
): Promise<UpdateFilter<PauseDocument>> {
  const set: Partial<PauseDocument> = update.$set ?? {};
  const unsetsAssignees = update.$unset !== undefined && "assignees" in update.$unset;
  const guarded = await guardedPauseParts({ db, session }, tenantId, {
    record: set.record ?? stored.record,
    closing: set.closing === undefined ? stored.closing : set.closing,
    assignees: unsetsAssignees ? undefined : (set.assignees ?? stored.assignees),
  });
  return { ...update, $set: { ...set, ...writtenParts(set, guarded), actorIds: guarded.actorIds } };
}

/** The guarded parts the update writes: those it sets itself, never a stored one it leaves. */
function writtenParts(
  set: Partial<PauseDocument>,
  guarded: GuardedPauseParts,
): Partial<PauseDocument> {
  return {
    ...(set.record === undefined ? {} : { record: guarded.record }),
    ...(set.closing === undefined ? {} : { closing: guarded.closing }),
    ...(set.assignees === undefined || guarded.assignees === undefined
      ? {}
      : { assignees: [...guarded.assignees] }),
  };
}

/** The open pauses assigned to the actor, by the assignees' index: whether it is the one assignee. */
export async function openPausesAssignedTo(
  pauses: Collection<PauseDocument>,
  tenantId: string,
  actorId: string,
): Promise<readonly ActorOpenPause[]> {
  const found = await pauses
    .find(
      { tenantId, status: PauseStatus.Pending, assignees: actorId },
      { projection: { pauseId: 1, assignees: 1 } },
    )
    .sort({ seq: 1 })
    .toArray();
  return found.map((one) => ({
    pauseId: one.pauseId,
    isSoleAssignee: new Set(one.assignees).size === 1,
  }));
}
