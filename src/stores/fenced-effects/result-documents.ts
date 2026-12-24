import { EffectErasedError, IdempotencyRunStatus, type IdempotencyRunOutcome } from "@agboss/core";
import {
  effectKeyIdentityOf,
  replayedFromOf,
  storedKeyFactsOf,
  type EffectKey,
} from "@agboss/core/stores";
import { z } from "zod";
import { idOf } from "../keys.js";
import { parsedOrUnreadable, readDocument } from "../unreadable.js";

/** One stored result: its key's identity, the token it was written under, its JSON as text. */
export interface ResultDocument {
  _id: string;
  token: number;
  result: string;
  storedAt: Date;
  /** When the result may be removed (`now + ttl` of the call), `null` for `Ttl.Forever`. */
  expiresAt: Date | null;
  /** What an erasure selects the row by (#1471): the key's tenant and tree, and the owner and thread when it names them. */
  tenantId: string;
  rootExecutionId: string;
  ownerId?: string;
  threadId?: string;
  /** A business key's (#508): the fingerprint as given — `""` kept as `""`, none as `null`. */
  fingerprint?: string | null;
  /** A business key's: the step that wrote it. */
  origin?: unknown;
}

const StoredResult = z.object({
  token: z.number().int(),
  result: z.string(),
  fingerprint: z.string().nullable().optional(),
  origin: z.unknown().optional(),
});

/** What an erasure leaves of a result (agbossjs/agboss#1471): its key and its mark, the payload fields `null`. */
const ErasedResult = z.object({ result: z.null() });

/**
 * The replay of a stored document: its result, its token, the step it names (a business key's). An erased one is refused
 * with `EffectErasedError` before anything is compared, never replayed and never run again.
 */
export function replayOf<TResult>(key: EffectKey, found: unknown): IdempotencyRunOutcome<TResult> {
  if (ErasedResult.safeParse(found).success) throw new EffectErasedError();
  const stored = readDocument("fenced effect result", found, StoredResult, {});
  const replayedFrom = replayedFromOf(key, {
    fingerprint: stored.fingerprint ?? null,
    origin: stored.origin ?? null,
  });
  return {
    status: IdempotencyRunStatus.Replayed,
    // written by this store as the JSON of the work's result
    result: parsedOrUnreadable("fenced effect result", stored.result, {
      name: key.name,
    }) as TResult,
    token: stored.token,
    ...(replayedFrom === undefined ? {} : { replayedFrom }),
  };
}

/** The document `key`'s result is stored as. */
export function resultDocumentOf(key: EffectKey, text: string, now: Date): ResultDocument {
  const stored: ResultDocument = {
    _id: idOf(effectKeyIdentityOf(key)),
    token: key.token,
    result: text,
    storedAt: now,
    expiresAt: key.expiresAt,
    tenantId: key.tenantId,
    rootExecutionId: key.rootExecutionId ?? key.leaseExecutionId,
    ...(key.ownerId === undefined ? {} : { ownerId: key.ownerId }),
    ...(key.threadId === undefined ? {} : { threadId: key.threadId }),
  };
  if (key.businessKey === undefined) return stored;
  const { fingerprint, origin } = storedKeyFactsOf(key);
  return {
    ...stored,
    fingerprint: fingerprint ?? null,
    ...(origin === undefined ? {} : { origin }),
  };
}
