import { ActorShape, actorIdsOf, rewrittenActors, type ActorMap } from "@agboss/core/stores";
import type { Document } from "mongodb";
import { z } from "zod";
import { Collections } from "../../connection/collections.js";
import { parsedAs, parsedOrUnreadable } from "../unreadable.js";

const ClosingShape = z.record(z.string(), z.unknown());

/**
 * Where an actor's identity sits in the six actor-bearing collections of MongoDB (agbossjs/agboss#1471, decision 118): per
 * collection, how a stored document is rewritten under a map (the core's walkers, over the shapes) and which ids it names
 * afterwards. A document names ids in its JSON text columns or in fields of its own; a field no walker names is never read.
 */

/** What one document becomes: the fields to set (only those that changed) and the ids it names now. */
export interface ActorRewrite {
  readonly set: Document;
  readonly ids: readonly string[];
}

/** One actor-bearing collection. */
export interface ActorSpec {
  readonly collection: string;
  /** The document rewritten under `map`. */
  readonly rewrite: (document: Document, map: ActorMap) => ActorRewrite;
}

const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

/** A JSON text column of `shape` rewritten: its new text when it changed, and its ids. */
function jsonColumn(
  document: Document,
  field: string,
  shape: ActorShape,
  map: ActorMap,
): { set: Document; ids: readonly string[] } {
  const text = textOf(document[field]);
  if (text === "") return { set: {}, ids: [] };
  const next = rewrittenActors(shape, parsedOrUnreadable(`stored ${field}`, text, {}), map);
  const nextText = JSON.stringify(next);
  return { set: nextText === text ? {} : { [field]: nextText }, ids: actorIdsOf(shape, next) };
}

/** The ids a set of fields names beside what the rewrite changed: the document's `actorIds` when they differ. */
function withIds(document: Document, set: Document, ids: readonly string[]): ActorRewrite {
  const unique = [...new Set(ids)];
  const before = new Set<string>(
    Array.isArray(document.actorIds) ? (document.actorIds as string[]) : [],
  );
  const same = before.size === unique.length && unique.every((id) => before.has(id));
  return { set: same ? set : { ...set, actorIds: unique }, ids: unique };
}

const pauses: ActorSpec = {
  collection: Collections.Pauses,
  rewrite: (document, map) => {
    const record = jsonColumn(document, "record", ActorShape.Pause, map);
    const set: Document = { ...record.set };
    const ids = [...record.ids];
    const closing = textOf(document.closing);
    if (closing !== "") {
      const parsed = parsedAs("pause closing", closing, {}, ClosingShape);
      if (parsed.answer !== undefined) {
        const answer = rewrittenActors(ActorShape.PauseAnswer, parsed.answer, map);
        const next = JSON.stringify({ ...parsed, answer });
        if (next !== closing) set.closing = next;
        ids.push(...actorIdsOf(ActorShape.PauseAnswer, answer));
      }
    }
    if (Array.isArray(document.assignees)) {
      const next = (
        rewrittenActors(ActorShape.Pause, { assignees: document.assignees }, map) as {
          assignees: string[];
        }
      ).assignees;
      if (JSON.stringify(next) !== JSON.stringify(document.assignees)) set.assignees = next;
      ids.push(...next);
    }
    return withIds(document, set, ids);
  },
};

const notices: ActorSpec = {
  collection: Collections.PauseNotices,
  rewrite: (document, map) => {
    // a document with no list of notices walks as it is: the walker leaves what is no list alone
    const list: unknown = document.notices;
    const next = rewrittenActors(ActorShape.Notices, list, map);
    const set: Document = {
      ...(JSON.stringify(next) === JSON.stringify(list) ? {} : { notices: next }),
    };
    return withIds(document, set, actorIdsOf(ActorShape.Notices, next));
  },
};

const pausedRuns: ActorSpec = {
  collection: Collections.PausedExecutions,
  rewrite: (document, map) => {
    const run = jsonColumn(document, "run", ActorShape.PausedRun, map);
    return withIds(document, run.set, run.ids);
  },
};

const answers: ActorSpec = {
  collection: Collections.PauseAnswers,
  rewrite: (document, map) => {
    const record = jsonColumn(document, "record", ActorShape.AnswerRecord, map);
    return withIds(document, record.set, record.ids);
  },
};

const transitions: ActorSpec = {
  collection: Collections.ThreadStatusTransitions,
  rewrite: (document, map) => {
    const actor = textOf(document.actor);
    if (actor === "") return withIds(document, {}, []);
    const next = map.id(actor);
    return withIds(document, next === actor ? {} : { actor: next }, [next]);
  },
};

/** The directives beside a history record (agbossjs/agboss#1529): their actors rewritten, and the ids they name. */
function steersColumn(
  document: Document,
  map: ActorMap,
): { set: Document; ids: readonly string[] } {
  if (!Array.isArray(document.steers)) return { set: {}, ids: [] };
  const next = rewrittenActors(ActorShape.History, { steers: document.steers }, map);
  const changed = JSON.stringify(next) !== JSON.stringify({ steers: document.steers });
  return {
    set: changed ? { steers: (next as { steers: unknown }).steers } : {},
    ids: actorIdsOf(ActorShape.History, next),
  };
}

const history: ActorSpec = {
  collection: Collections.ExecutionHistory,
  rewrite: (document, map) => {
    const record = jsonColumn(document, "record", ActorShape.History, map);
    const steers = steersColumn(document, map);
    // a compaction writes only a record it read at this revision: one rewritten here is never overwritten by an older read
    const rev = typeof document.rev === "number" ? document.rev : 0;
    const set = record.set.record === undefined ? record.set : { ...record.set, rev: rev + 1 };
    return withIds(document, { ...set, ...steers.set }, [...record.ids, ...steers.ids]);
  },
};

/** The pause store's collections, the history store's and the record store's. */
export const PAUSE_ACTORS: readonly ActorSpec[] = [pauses, notices, pausedRuns];
export const HISTORY_ACTORS: readonly ActorSpec[] = [history];
export const RECORD_ACTORS: readonly ActorSpec[] = [answers, transitions];
