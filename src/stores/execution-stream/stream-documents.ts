import type { ExecutionStreamSlice, SequencedExecutionEvent } from "@agboss/core";
import { z } from "zod";

/**
 * The documents of the execution streams (agbossjs/agboss#1613), read back validated. An event is kept as its JSON text (its
 * keys are the application's: a `$` or a `.` in one is no field name), beside the fields a reader and an erasure select by.
 */

/** A tree's head: the sequence counter and the ring buffer's first sequence. */
export interface HeadDocument {
  _id: string;
  tenantId: string;
  rootExecutionId: string;
  threadId: string;
  ownerId: string | null;
  firstSeq: number;
  lastSeq: number;
  isTerminal: boolean;
  /** The newest event's time, ms. */
  updatedAt: number;
  expiresAt: Date | null;
}

/** One event of a tree's stream. */
export interface EventDocument {
  _id: string;
  tenantId: string;
  rootExecutionId: string;
  threadId: string;
  ownerId: string | null;
  seq: number;
  executionId: string;
  parentExecutionId: string | null;
  workflow: string;
  at: string;
  event: string;
}

const Head = z.object({
  ownerId: z.string().nullable().default(null),
  firstSeq: z.number().int(),
  lastSeq: z.number().int(),
  isTerminal: z.boolean(),
  updatedAt: z.number(),
});

/** A stored head: what the readers and the next append continue from. */
export const headOf = (found: unknown): z.infer<typeof Head> => Head.parse(found);

const Event = z.object({
  seq: z.number().int(),
  at: z.string(),
  tenantId: z.string(),
  rootExecutionId: z.string(),
  executionId: z.string(),
  parentExecutionId: z.string().nullable().default(null),
  workflow: z.string(),
  event: z.string(),
});

/** A stored event as the contract gives it back. */
export function eventOf(found: unknown): SequencedExecutionEvent {
  const stored = Event.parse(found);
  return {
    sequence: stored.seq,
    at: stored.at,
    tenantId: stored.tenantId,
    rootExecutionId: stored.rootExecutionId,
    executionId: stored.executionId,
    ...(stored.parentExecutionId === null ? {} : { parentExecutionId: stored.parentExecutionId }),
    workflow: stored.workflow,
    event: JSON.parse(stored.event) as SequencedExecutionEvent["event"],
  };
}

/** The slice a head and its events make. */
export const sliceOf = (
  head: z.infer<typeof Head>,
  events: readonly unknown[],
): ExecutionStreamSlice => ({
  events: events.map(eventOf),
  firstAvailableSequence: head.firstSeq,
  lastSequence: head.lastSeq,
  isTerminal: head.isTerminal,
});
