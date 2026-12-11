import {
  ApplicationContext,
  Injectable,
  StoreClock,
  type ExecutionIdentity,
  type ExecutionLease,
  type StoreDescriptor,
} from "@agboss/core";
import { remainingOf } from "@agboss/core/stores";
import type { Milliseconds } from "@agboss/core/units";
import { Collections } from "../connection/collections.js";
import { MongoConnection } from "../connection/mongodb-connection.js";
import { settled } from "../connection/outcome.js";
import { DUPLICATE_KEY, hasCode, treeIdOf } from "./keys.js";
import {
  DROP_OLD_NAMES,
  heldBy,
  leaseOf,
  type LeaseDocument,
  liveHeldBy,
  takeable,
  unleased,
  takePipeline,
  STORED_TOKEN,
  Yielded,
} from "./lease-documents.js";
import { MongoErasureLeases } from "./mongo-erasure-leases.repository.js";
import { storeNowOf } from "./store-time.js";
import { claimedWithKeys } from "./erasure/erasure-claim.js";
import { fencesOf } from "./tree-fence.js";
import type { DataMap } from "@agboss/core";
import { EXECUTION_LEASE_DATA_MAP, LEASE_ERASED_MID_PHASE } from "./erasure/data-maps-trees.js";
import { erasingBy } from "./erasure/erase-by-map.js";

/**
 * `ExecutionLeaseRepository` on MongoDB (#265, agbossjs/agboss#527): one document per tree with its
 * latest lease, and every operation **one single-document command** — atomic by itself, no
 * transaction:
 *
 * - `acquire` is one conditional `findOneAndUpdate` of the tree's document — matched only when its
 *   lease is takeable: not finished (#520), released or expired by the store's time — and, when it
 *   matched none, one upsert that matches only a tree with no lease yet (MongoDB allows no `$expr`
 *   in an upsert's filter): a tree with a held or finished lease makes its insert a duplicate
 *   `_id`, refused. Each is atomic, and a lease document is never removed, so of two instances
 *   exactly one takes a free lease — the server runs the loser's update again on its write conflict
 *   and re-evaluates the filter on the winner's document. The replaced lease's holder is the new
 *   one's `takenOverFrom` (#501) when it expired without a release, or was closed by a check (#508).
 * - `renew`, `yield` and `reclaim` are one update matching the holder, the token, not released and
 *   live (`expiresAt > now`, #534); `release` and `retire` match the holder and the token.
 * - `claimExecutionId` (#591) is one insert into `agboss_execution_ids`: a duplicate `_id`
 *   is `false`.
 *
 * Time is the server's (agbossjs/agboss#533: `$$NOW`, bound once per command on the primary; a
 * test's clock as a literal when one is injected); `expiresAt = now + lease` in the same command,
 * so every take and renewal answers exactly `lease` left. Every write is acknowledged by a majority
 * on the journal, and retried exactly once by the driver when its reply is lost (retryable writes):
 * a failover never rolls an epoch back, and no call takes a lease twice.
 */
@Injectable({ deps: [MongoConnection, StoreClock, ApplicationContext], effect: "writes-db" })
export class MongoExecutionLeaseRepository extends MongoErasureLeases {
  /** What this store keeps and what an erasure does to it (agbossjs/agboss#1470). */
  static readonly dataMap: DataMap = EXECUTION_LEASE_DATA_MAP;

  /** Executes the data map's erasure for the scope (agbossjs/agboss#1471). */
  readonly eraseData = erasingBy(() => this.connection, LEASE_ERASED_MID_PHASE);

  /** One transactional backend with the other MongoDB stores (agbossjs/agboss#526). */
  static override readonly store: StoreDescriptor = { backend: "mongodb" };

  get #leases() {
    return this.leases;
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  claimExecutionId(identity: ExecutionIdentity): Promise<boolean> {
    return settled("claimExecutionId", () => this.#claimExecutionId(identity));
  }

  /**
   * Claims the id once with the tree it belongs to (agbossjs/agboss#1471, ADR-0037), in one transaction: refused for
   * good once the root's fence says erased (`ExecutionError.Erased`), refused while an unfinished erasure blocks the
   * keys it is given or the keys its root's fence carries (`ErasureInProgressError`); the tree's fence document
   * carries the owner and thread it was started for. A block opened after this transaction's snapshot finds the
   * tree on its next enumeration (the fence document and the id are committed with the claim).
   */
  async #claimExecutionId(identity: ExecutionIdentity): Promise<boolean> {
    try {
      return await this.connection.inTransaction(({ db, session }) =>
        claimedWithKeys(db, session, identity),
      );
    } catch (error) {
      if (hasCode(error, DUPLICATE_KEY)) return false;
      throw error;
    }
  }

  async #acquire(
    tenantId: string,
    rootExecutionId: string,
    duration: Milliseconds,
  ): Promise<ExecutionLease | undefined> {
    const id = treeIdOf(tenantId, rootExecutionId);
    const now = storeNowOf(this.clock);
    const take = takePipeline(
      tenantId,
      rootExecutionId,
      this.applicationContext.instanceId,
      duration,
      now,
    );
    const key = { tenantId, rootExecutionId };
    // the tree's stored lease, taken over when it is takeable — one conditional update
    const taken = await this.#leases.findOneAndUpdate(takeable(id, now), take, {
      returnDocument: "after",
    });
    if (taken !== null) return leaseOf(taken, duration, key);
    try {
      // none taken over: the first lease of the tree, inserted unless a document is there
      const first = await this.#leases.findOneAndUpdate(unleased(id), take, {
        upsert: true,
        returnDocument: "after",
      });
      return first === null ? undefined : leaseOf(first, duration, key);
    } catch (error) {
      if (!hasCode(error, DUPLICATE_KEY)) throw error;
      // a document is there: a seed a cancel made since the take (#1117) — takeable, token 1 —,
      // or a lease held by another, or finished: the take is run once more, else refused
      const seeded = await this.#leases.findOneAndUpdate(takeable(id, now), take, {
        returnDocument: "after",
      });
      return seeded === null ? undefined : leaseOf(seeded, duration, key);
    }
  }

  async #renew(held: ExecutionLease, duration: Milliseconds): Promise<Milliseconds | undefined> {
    const now = storeNowOf(this.clock);
    const renewed = await this.#leases.updateOne(liveHeldBy(held, now), [
      { $set: { token: STORED_TOKEN, expiresAt: { $add: [now, duration] } } },
      DROP_OLD_NAMES,
    ]);
    return renewed.matchedCount === 1 ? duration : undefined;
  }

  async #release(held: ExecutionLease): Promise<void> {
    // a lease closed by a check stays `superseded`, a finished one `finished`: not written here
    await this.#leases.updateOne(heldBy(held), [
      { $set: { token: STORED_TOKEN, released: true } },
      DROP_OLD_NAMES,
    ]);
  }

  async #retire(held: ExecutionLease): Promise<void> {
    await this.#leases.updateOne(heldBy(held), [
      { $set: { token: STORED_TOKEN, released: true, finished: true, yielded: false } },
      DROP_OLD_NAMES,
    ]);
  }

  async #yield(held: ExecutionLease): Promise<Milliseconds | undefined> {
    const now = storeNowOf(this.clock);
    // the time left by the one command's time (`yieldedAt`), not extended: a yield is no renewal
    const yielded = await this.#leases.findOneAndUpdate(
      liveHeldBy(held, now),
      [{ $set: { token: STORED_TOKEN, yielded: true, yieldedAt: now } }, DROP_OLD_NAMES],
      { returnDocument: "after" },
    );
    if (yielded === null) return undefined;
    const { expiresAt, yieldedAt } = Yielded.parse(yielded);
    return remainingOf(expiresAt, yieldedAt);
  }

  /**
   * The same holder's new lease (token + 1) in one transaction with the tree's fence: while the tree is paused
   * `Immediate` from outside or held by the framework (#1458), the reclaimed lease inherits the fence (`$max`, never lowered), so the root's
   * write on the reclaimed token is refused like any other (#1341c). The lease document and the fence document
   * are written together; under an `AfterStep` pause, after an unpause or with none the fence stays.
   */
  async #reclaim(
    held: ExecutionLease,
    duration: Milliseconds,
  ): Promise<ExecutionLease | undefined> {
    return this.connection.inTransaction(async ({ db, session }) => {
      const now = storeNowOf(this.clock);
      const reclaimed = await db
        .collection<LeaseDocument>(Collections.ExecutionLeases)
        .findOneAndUpdate(
          liveHeldBy(held, now),
          [
            {
              $set: {
                token: { $add: [STORED_TOKEN, 1] },
                yielded: false,
                expiresAt: { $add: [now, duration] },
                previousHolder: null,
                previousToken: null,
              },
            },
            DROP_OLD_NAMES,
          ],
          { returnDocument: "after", session },
        );
      if (reclaimed === null) return undefined;
      const lease = leaseOf(reclaimed, duration, held);
      await fencesOf(db).updateOne(
        {
          _id: treeIdOf(held.tenantId, held.rootExecutionId),
          // an Immediate pause or a framework hold (`raisedFenceOnReclaim` of the core's SQLite store)
          $or: [
            { isExternallyPaused: true, externalPauseMode: "immediate" },
            { holdReason: { $type: "string" } },
          ],
        },
        [
          {
            $set: {
              fencedThroughToken: { $max: [{ $ifNull: ["$fencedThroughToken", 0] }, lease.token] },
            },
          },
        ],
        { session },
      );
      return lease;
    });
  }

  // every write below is one command the driver retries once; what its retry could not resolve is
  // an error of unknown outcome (agbossjs/agboss#1017, `outcome.ts`)
  acquire(
    tenantId: string,
    rootExecutionId: string,
    duration: Milliseconds,
  ): Promise<ExecutionLease | undefined> {
    return settled("acquire", () => this.#acquire(tenantId, rootExecutionId, duration));
  }

  renew(held: ExecutionLease, duration: Milliseconds): Promise<Milliseconds | undefined> {
    return settled("renew", () => this.#renew(held, duration));
  }

  release(held: ExecutionLease): Promise<void> {
    return settled("release", () => this.#release(held));
  }

  retire(held: ExecutionLease): Promise<void> {
    return settled("retire", () => this.#retire(held));
  }

  yield(held: ExecutionLease): Promise<Milliseconds | undefined> {
    return settled("yield", () => this.#yield(held));
  }

  reclaim(held: ExecutionLease, duration: Milliseconds): Promise<ExecutionLease | undefined> {
    return settled("reclaim", () => this.#reclaim(held, duration));
  }
}
