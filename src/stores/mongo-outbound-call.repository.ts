import { Injectable, StoreClock, AllowInProcessState } from "@agboss/core";
import {
  OutboundCallRepository,
  pendingOutboundCallOf,
  type EffectKey,
  type OutboundCallClaim,
  type OutboundCallFailure,
  type OutboundCallIntent,
  type OutboundCallLease,
  type OutboundCallLeaseState,
  type OutboundCallRecord,
  type OutboundCallState,
  type OutboundCallStatusQuery,
  type Page,
  type StoreDescriptor,
} from "@agboss/core/stores";
import { OutboundCallStatus } from "@agboss/core";
import type { Collection, Filter } from "mongodb";
import { z } from "zod";
import { selfOf } from "../connection/watch-client.js";
import { Collections } from "../connection/collections.js";
import { MongoConnection } from "../connection/mongodb-connection.js";
import type { MongoTransaction } from "../connection/transaction.js";
import { checkCancel } from "./cancel-fence.js";
import { checkFence } from "./fence.js";
import { fencedOrderKeysOf, inLocalOrder } from "./local-order.js";
import { foundOf, isRecordedBefore } from "./outbound-calls/outbound-call-lookup.js";
import { isMoved } from "./outbound-calls/outbound-call-move.js";
import { leaseStateIn } from "./outbound-calls/lease-state.js";
import {
  callIdOf,
  callRecordOf,
  NOT_ERASED_CALL,
  type AsRead,
  type Change,
  type ChangeAt,
  type OutboundCallDocument,
} from "./outbound-calls/outbound-call-documents.js";
import { nextSequence } from "./sequence.js";
import { pageLimitOf, seqOfCursor } from "./outbound-call-pages.js";
import { assertKeyAtEntry } from "./key-entry.js";
import type { DataMap } from "@agboss/core";
import { OUTBOUND_CALL_DATA_MAP } from "./erasure/data-maps-calls.js";
import { erasingBy } from "./erasure/erase-by-map.js";

/** A page's last document's place in the record order (agbossjs/agboss#825), checked: documents are never trusted. */
const SeqOf = z.object({ seq: z.number().int().positive() });

/**
 * `OutboundCallRepository` on MongoDB (agbossjs/agboss#505, #508, #527): one document per intent in
 * `agboss_outbound_calls`, beside the leases and the scopes' marks of the fenced effects. Every
 * fenced method is one transaction (`MongoConnection.inTransaction`): the key's name and business
 * key checked, the lease locked by a write and checked, the scope's mark raised (`checkFence`),
 * then one command. `saveIfAbsent` is an upsert with `$setOnInsert` on the key's `_id` — of two
 * savers exactly one inserts (the other conflicts, is run again and finds it; while a secret is replaced
 * both lock the key's two identities first, agbossjs/agboss#1628); every move is one
 * `updateOne` whose filter is the status, attempt and attempt owner the caller read — a
 * compare-and-set, also for one business key moved under two leases that no lease lock
 * serializes: the second writer of the document conflicts and is run again on the first's result.
 * `leaseStateOf` locks the lease and closes an expired one in the same transaction. The order
 * recorded is a sequence drawn before the transaction. Listed with `MongoExecutionLeaseRepository`.
 */
@AllowInProcessState({
  reason:
    "calls of one instance on one key run in call order (local-order.ts): a per-process queue, the guarantee across instances is the transaction",
})
@Injectable({ deps: [MongoConnection, StoreClock], effect: "writes-db" })
export class MongoOutboundCallRepository extends OutboundCallRepository {
  /** What this store keeps and what an erasure does to it (agbossjs/agboss#1470). */
  static readonly dataMap: DataMap = OUTBOUND_CALL_DATA_MAP;

  /** Executes the data map's erasure for the scope (agbossjs/agboss#1471). */
  readonly eraseData = erasingBy(() => this.connection, OUTBOUND_CALL_DATA_MAP);

  /** One transactional backend with the other MongoDB stores (agbossjs/agboss#526). */
  static override readonly store: StoreDescriptor = { backend: "mongodb" };

  /**
   * The connection itself, never the effect guard's proxy of it (#1459): this store is called from a step's body (it is the
   * `runOnce`'s own, fenced) and the guard refuses a call of the connection made there, where the store's own `inTransaction`
   * is made before the effect's callback begins.
   */
  private readonly connection: MongoConnection;

  constructor(
    connection: MongoConnection,
    private readonly clock: StoreClock,
  ) {
    super();
    this.connection = selfOf(connection);
  }

  get #calls(): Collection<OutboundCallDocument> {
    return this.connection.db.collection<OutboundCallDocument>(Collections.OutboundCalls);
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  findByKey(key: EffectKey): Promise<OutboundCallRecord | undefined> {
    return this.#fenced(key, false, async ({ session }, now) => {
      const found = await foundOf(this.#calls, key, session);
      // read at the store's time the fence decided by (agbossjs/agboss#658), never stored
      return found === null ? undefined : { ...callRecordOf(found), readAt: now.toISOString() };
    });
  }

  async saveIfAbsent(key: EffectKey, intent: OutboundCallIntent): Promise<boolean> {
    // the key's name, business key and fingerprint decision (agbossjs/agboss#508, #538, #825)
    assertKeyAtEntry(key);
    const seq = await nextSequence(this.connection.db, Collections.OutboundCalls);
    // a new intent is a new send (agbossjs/agboss#909): refused after the tree's cancel
    return this.#fenced(key, true, async (transaction, now) => {
      const { session } = transaction;
      if (await isRecordedBefore(transaction, this.#calls, key, this.clock.now())) return false;
      // its first attempt starts at the store's time (agbossjs/agboss#658: the server's own)
      const startedAt = now.toISOString();
      const record = {
        ...pendingOutboundCallOf(key, intent, this.clock.now()),
        attemptStartedAt: startedAt,
        firstAttemptStartedAt: startedAt,
      };
      const document: OutboundCallDocument = {
        _id: callIdOf(key),
        ...{ seq, record, tenantId: key.tenantId, rootExecutionId: intent.rootExecutionId },
        // a key with no owner or thread writes no field: the client leaves out an undefined one (`ignoreUndefined`)
        ...{ ownerId: key.ownerId, threadId: key.threadId },
        ...{ status: record.status, attempt: record.attempt, attemptOwner: record.attemptOwner },
        expiresAt: null,
      };
      const saved = await this.#calls.updateOne(
        { _id: document._id },
        { $setOnInsert: document },
        { upsert: true, session },
      );
      return saved.upsertedCount === 1;
    });
  }

  markPending(
    key: EffectKey,
    expected: OutboundCallState,
    claim: OutboundCallClaim,
  ): Promise<boolean> {
    // the next attempt starts at the store's time (agbossjs/agboss#658); the first's start is kept
    const status = OutboundCallStatus.Pending;
    const claimed = (now: Date): Change => ({
      fields: { status, ...claim, attemptStartedAt: now.toISOString() },
    });
    return this.#moved(key, expected, claimed, true);
  }

  markCompleted(
    key: EffectKey,
    attemptOwner: string,
    result: string,
    expiresAt: Date | null,
  ): Promise<boolean> {
    const endedAt = this.clock.now().toISOString();
    const status = OutboundCallStatus.Completed;
    return this.#moved(key, { status: OutboundCallStatus.Pending, attemptOwner }, () => ({
      fields: { status, result, endedAt },
      expiresAt,
    }));
  }

  markFailed(
    key: EffectKey,
    attemptOwner: string,
    failure: OutboundCallFailure,
    expiresAt: Date | null,
  ): Promise<boolean> {
    const endedAt = this.clock.now().toISOString();
    const { name, code, message } = failure;
    const fields = {
      status: OutboundCallStatus.Failed,
      failure: { name, code, message },
      endedAt,
    };
    return this.#moved(key, { status: OutboundCallStatus.Pending, attemptOwner }, () => ({
      fields,
      expiresAt,
    }));
  }

  findAllByTenantIdAndRootExecutionId(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<readonly OutboundCallRecord[]> {
    return this.#where({ tenantId, rootExecutionId, ...NOT_ERASED_CALL });
  }

  /**
   * A page of a tenant's calls in `status` (agbossjs/agboss#825): keyset on `seq` — drawn once per intent from the
   * sequence, never reused, never changed by a move — on the index `by_status`; the cursor is the
   * page's last `seq`, as text.
   */
  async findAllByTenantIdAndStatus(
    query: OutboundCallStatusQuery,
  ): Promise<Page<OutboundCallRecord>> {
    const { tenantId, status, cursor } = query;
    const limit = pageLimitOf(query.limit);
    const from = cursor === undefined ? 0 : seqOfCursor(cursor);
    const found = await this.#calls
      .find({ tenantId, status, seq: { $gt: from }, ...NOT_ERASED_CALL })
      .sort({ seq: 1 })
      .limit(limit + 1)
      .toArray();
    const page = found.slice(0, limit);
    const items = page.map(callRecordOf);
    // more than a page was found: the page is not empty (a limit is from 1), its last `seq` the cursor
    return found.length <= limit
      ? { items }
      : { items, nextCursor: String(SeqOf.parse(page.at(-1)).seq) };
  }

  /**
   * Removes the ended calls whose `expiresAt` has come (`<= now`): a call with none (`Ttl.Forever`,
   * or still pending: `null`, which `$lte` never matches) is never removed. How many went.
   */
  async deleteExpired(now: Date): Promise<number> {
    const removed = await this.#calls.deleteMany({ expiresAt: { $type: "date", $lte: now } });
    return removed.deletedCount;
  }

  leaseStateOf(lease: OutboundCallLease): Promise<OutboundCallLeaseState> {
    return this.connection.inTransaction(({ db, session }) =>
      leaseStateIn(db, session, lease, this.clock),
    );
  }

  async #where(filter: Filter<OutboundCallDocument>): Promise<readonly OutboundCallRecord[]> {
    const found = await this.#calls.find(filter).sort({ seq: 1 }).toArray();
    return found.map(callRecordOf);
  }

  /**
   * The compare-and-set of `key`'s document, fenced: `changeAt(now)` — `now` the store's time the
   * fence decided by — written under the key's lease and token only while it is still `from`; one
   * `updateOne` for each identity the document can have, `true` when one matched.
   */
  #moved(key: EffectKey, from: AsRead, changeAt: ChangeAt, isSend = false): Promise<boolean> {
    return this.#fenced(key, isSend, ({ session }, now) =>
      isMoved(this.#calls, key, from, changeAt(now), session),
    );
  }

  /**
   * `work` after the fencing checks (the lease locked, the mark raised) and, for a method that
   * starts a send (`isSend`), the tree's cancel (agbossjs/agboss#909), in one transaction.
   */
  async #fenced<TValue>(
    key: EffectKey,
    isSend: boolean,
    work: (transaction: MongoTransaction, now: Date) => Promise<TValue>,
  ): Promise<TValue> {
    // the key's name, business key and fingerprint decision (agbossjs/agboss#508, #538, #825)
    assertKeyAtEntry(key);
    // this instance's calls on one lease or business key commit in the order they were made
    return inLocalOrder(this, fencedOrderKeysOf(key, callIdOf(key)), () =>
      this.connection.inTransaction(async (transaction) => {
        const { db, session } = transaction;
        const now = await checkFence(db, session, key, this.clock);
        if (isSend) await checkCancel(db, session, key);
        return work(transaction, now);
      }),
    );
  }
}
