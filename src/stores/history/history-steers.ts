import { ExecutionSteerStatus, type ExecutionSteerEntry } from "@agboss/core";
import { ActorShape } from "@agboss/core/stores";
import type { Document } from "mongodb";
import { z } from "zod";
import { Collections } from "../../connection/collections.js";
import { guardedActors, type ActorScope } from "../actors/actor-guard.js";
import { readDocument } from "../unreadable.js";

/**
 * An execution's operator directives in its history document (agbossjs/agboss#1529): the field `steers`, an
 * array of subdocuments beside the record's text (never in it), so a `save` keeps them by one `$ifNull` in its
 * own pipeline and a payload compaction, which rewrites the text only, never touches them. `recordSteer` merges
 * one entry by its `steerId` in a transaction — the read and the write of one document, so a concurrent save,
 * merge or anonymisation is a write conflict run again — with its actor guarded (#1471) and its id in
 * `actorIds`, the multikey index an anonymisation reads.
 */

const StoredSteer = z.strictObject({
  steerId: z.string(),
  status: z.enum(ExecutionSteerStatus),
  actor: z.strictObject({ id: z.string(), orgId: z.string().optional() }).optional(),
  targetAgent: z.string().optional(),
  createdAt: z.string().optional(),
  settledAt: z.string().optional(),
  consumedBy: z.string().optional(),
  consumedByExecutionId: z.string().optional(),
});

const Steers = z.object({ steers: z.array(StoredSteer).optional() });

/** The directives a document keeps (`undefined` when it has none); a field of another shape is unreadable. */
export const steersOfDocument = (found: unknown): ExecutionSteerEntry[] | undefined =>
  readDocument("execution history steers", found, Steers, { executionId: "executionId" }).steers;

/** An entry as the document keeps it: only its defined fields (the driver would store an `undefined` as `null`). */
export const storedSteerOf = (entry: ExecutionSteerEntry): ExecutionSteerEntry =>
  StoredSteer.parse(JSON.parse(JSON.stringify(entry)));

/**
 * The fields of a directive's recording: who, for which agent and when — never what settled it. A field the entry
 * lacks is `undefined` here and written as no field (the client's `ignoreUndefined`), so a merge never blanks one.
 */
const recordingOf = (entry: ExecutionSteerEntry): Partial<ExecutionSteerEntry> => ({
  actor: entry.actor,
  targetAgent: entry.targetAgent,
  createdAt: entry.createdAt,
});

/**
 * `entry` merged into `steers` by its `steerId` (the core's rule, `steeredRecordOf`): appended when new; else the
 * recording's fields kept from whichever write had them, and the status and what settled it taken from the
 * incoming write only while the stored one is `Pending` — a settled directive never moves again.
 */
export function mergedSteers(
  steers: readonly ExecutionSteerEntry[],
  entry: ExecutionSteerEntry,
): ExecutionSteerEntry[] {
  const found = steers.find((one) => one.steerId === entry.steerId);
  if (found === undefined) return [...steers, entry];
  const merged: ExecutionSteerEntry =
    found.status === ExecutionSteerStatus.Pending
      ? { ...found, ...entry }
      : { ...recordingOf(entry), ...found };
  return steers.map((one) => (one.steerId === entry.steerId ? merged : one));
}

/** The actor ids of the directives at `path` (an aggregation expression): an entry with no actor names none. */
export const steerActorIdsOf = (path: string): Document => ({
  $map: {
    input: {
      $filter: {
        input: { $ifNull: [path, []] },
        cond: { $eq: [{ $type: "$$this.actor.id" }, "string"] },
      },
    },
    in: "$$this.actor.id",
  },
});

/** What a merge reads of the document: its directives and the id it names them by, never the record's text. */
const STEERS_ONLY = { executionId: 1, steers: 1 } as const;

/** The document's actor ids, kept: every saved document has them (the save writes `actorIds`). */
// Stryker disable next-line ArrayDeclaration: equivalent, a saved document always has actorIds, so the fallback is never read
const NO_IDS: readonly string[] = [];
const KEPT_IDS = { $ifNull: ["$actorIds", NO_IDS] };

/** `recordSteer` in the caller's transaction: `false`, nothing written, for a document that is not there. */
export async function recordedHistorySteer(
  scope: ActorScope,
  key: { readonly _id: string; readonly tenantId: string },
  entry: ExecutionSteerEntry,
): Promise<boolean> {
  const history = scope.db.collection<Document & { _id: string }>(Collections.ExecutionHistory);
  const found = await history.findOne(
    { _id: key._id },
    { session: scope.session, projection: STEERS_ONLY },
  );
  if (found === null) return false;
  // an anonymised actor is never written back (#1471): the entry is guarded as a history record's directive
  const guarded = await guardedActors(scope, key.tenantId, ActorShape.History, {
    steers: [storedSteerOf(entry)] as const,
  });
  const steers = mergedSteers(steersOfDocument(found) ?? [], guarded.steers[0]);
  await history.updateOne(
    { _id: key._id },
    [
      { $set: { steers: { $literal: steers } } },
      {
        $set: {
          actorIds: { $setUnion: [KEPT_IDS, steerActorIdsOf("$steers")] },
        },
      },
    ],
    { session: scope.session },
  );
  return true;
}
