import type {
  ExecutionStreamAppendOptions,
  ExecutionStreamTreeKey,
  SequencedExecutionEvent,
} from "@agboss/core";
import type { ClientSession, Collection, Db } from "mongodb";
import { Collections } from "../../connection/collections.js";
import type { MongoConnection } from "../../connection/mongodb-connection.js";
import { assertNotErased } from "../erasure/erasure-guard.js";
import { DUPLICATE_KEY, hasCode, idOf } from "../keys.js";
import { headOf, type EventDocument, type HeadDocument } from "./stream-documents.js";

/**
 * `appendBatch` (agbossjs/agboss#1613): the erased check, the head's last sequence, the inserts, the trim and the head's write
 * are one transaction. The head is read and written in it, so two writers of one tree conflict on it: the loser runs again on a
 * snapshot that holds the winner's events and takes the next sequences — never one sequence twice. The first write of a tree
 * (no head to conflict on) ends in a duplicate key for the loser, which runs again once the winner's head is there.
 */

const TRIES = 3;

type Batch = readonly Omit<SequencedExecutionEvent, "sequence">[];

/** The events of the batch as documents, from the sequence after `last`. */
const documentsOf = (tree: ExecutionStreamTreeKey, events: Batch, last: number): EventDocument[] =>
  events.map((event, at) => ({
    _id: idOf(tree.tenantId, tree.rootExecutionId, last + at + 1),
    tenantId: tree.tenantId,
    rootExecutionId: tree.rootExecutionId,
    threadId: tree.threadId,
    ownerId: tree.ownerId ?? null,
    seq: last + at + 1,
    executionId: event.executionId,
    parentExecutionId: event.parentExecutionId ?? null,
    workflow: event.workflow,
    at: event.at,
    event: JSON.stringify(event.event),
  }));

/** The newest event's time in ms: `Date.parse` of its ISO text, 0 when it is none. */
const newestOf = (events: Batch): number =>
  Math.max(0, ...events.map((event) => Date.parse(event.at) || 0));

/** The tree's head: its sequences, its end, the newest event's time, its owner, and the expiry the batch gives. */
async function writtenHead(
  heads: Collection<HeadDocument>,
  session: ClientSession,
  write: {
    readonly tree: ExecutionStreamTreeKey;
    readonly events: Batch;
    readonly options: ExecutionStreamAppendOptions;
  },
  now: {
    readonly stored: ReturnType<typeof headOf> | undefined;
    readonly last: number;
    readonly kept: number;
  },
): Promise<void> {
  const { tree, events, options } = write;
  const { stored } = now;
  await heads.updateOne(
    { _id: idOf(tree.tenantId, tree.rootExecutionId) },
    {
      $set: {
        firstSeq: Math.max(stored?.firstSeq ?? 1, now.kept + 1),
        lastSeq: now.last,
        isTerminal: options.isTerminal === true,
        updatedAt: Math.max(stored?.updatedAt ?? 0, newestOf(events)),
        ownerId: stored?.ownerId ?? tree.ownerId ?? null,
        // an expiry given replaces the one there; none leaves it as it was
        ...(options.expiresAt === undefined ? {} : { expiresAt: options.expiresAt }),
      },
      $setOnInsert: {
        tenantId: tree.tenantId,
        rootExecutionId: tree.rootExecutionId,
        threadId: tree.threadId,
        ...(options.expiresAt === undefined ? { expiresAt: null } : {}),
      },
    },
    { upsert: true, session },
  );
}

async function appendedIn(
  db: Db,
  session: ClientSession,
  write: {
    readonly tree: ExecutionStreamTreeKey;
    readonly events: Batch;
    readonly max: number;
    readonly options: ExecutionStreamAppendOptions;
  },
): Promise<number> {
  const { tree, events, max } = write;
  await assertNotErased(db, session, tree, "appendExecutionStream");
  const _id = idOf(tree.tenantId, tree.rootExecutionId);
  const heads = db.collection<HeadDocument>(Collections.ExecutionStreamHeads);
  const found = await heads.findOne({ _id }, { session });
  const stored = found === null ? undefined : headOf(found);
  const last = (stored?.lastSeq ?? 0) + events.length;
  if (events.length > 0)
    await db
      .collection<EventDocument>(Collections.ExecutionStreamEvents)
      .insertMany(documentsOf(tree, events, stored?.lastSeq ?? 0), { session });
  const kept = Math.max(0, last - max);
  await db
    .collection<EventDocument>(Collections.ExecutionStreamEvents)
    .deleteMany(
      { tenantId: tree.tenantId, rootExecutionId: tree.rootExecutionId, seq: { $lte: kept } },
      { session },
    );
  await writtenHead(heads, session, write, { stored, last, kept });
  return last;
}

/** Appends the batch; the new last sequence. */
export async function appendedBatch(
  connection: MongoConnection,
  write: {
    readonly tree: ExecutionStreamTreeKey;
    readonly events: Batch;
    readonly max: number;
    readonly options: ExecutionStreamAppendOptions;
  },
): Promise<number> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await connection.inTransaction(({ db, session }) => appendedIn(db, session, write));
    } catch (error) {
      if (!hasCode(error, DUPLICATE_KEY) || tries >= TRIES) throw error;
    }
  }
}
