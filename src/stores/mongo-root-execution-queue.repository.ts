import {
  ApplicationContext,
  Clock,
  ExecutionRecordStatus,
  Injectable,
  Logger,
  LogLevel,
  RootExecutionQueueRepository,
  type ChildExecutionQueueWatch,
  type DataMap,
  type EnqueueRootOutcome,
  type QueuedRootExecution,
  type RootExecutionQueueCounts,
  type RunningRootPage,
} from "@agboss/core";
import type { Collection, Filter } from "mongodb";
import { Collections } from "../connection/collections.js";
import { MongoConnection } from "../connection/mongodb-connection.js";
import { ROOT_EXECUTION_QUEUE_DATA_MAP } from "./erasure/data-maps-queue.js";
import { finishedRootQueue } from "./erasure/erase-late.js";
import { holdsDataByMap } from "./erasure/holds-data.js";
import { erasedRootQueue } from "./root-queue/root-queue-erase.js";
import { claimedRoot } from "./root-queue/root-queue-claim.js";
import { enqueuedRoot } from "./root-queue/root-queue-enqueue.js";
import { rootOf, type RootDocument } from "./root-queue/root-queue-documents.js";
import { codecBlockedOf, countsOf, runningPageOf } from "./root-queue/root-queue-reads.js";
import { withdrawnWhere } from "./root-queue/root-queue-withdraw.js";
import { idOf } from "./keys.js";
import { MongoQueueWatch } from "./queue-watch.js";

/**
 * `RootExecutionQueueRepository` on MongoDB (agbossjs/agboss#1614, ADR-0045): one document per root `app.enqueue` accepted, in
 * `agboss_root_execution_queue`. A save is one transaction (the erased check, the replay and business-key checks, the insert;
 * a business key is unique per tenant by a partial unique index). A claim is one `findOneAndUpdate` of the longest-waiting
 * `queued` row — of two instances exactly one gets it, the server runs the loser again on its write conflict — or, with
 * `codecs`, one conditional update of the first row no unread head holds back. A completion, a requeue and a withdrawal are
 * conditional on the status, so they never both win with a claim. `watchQueued` is a change stream on the collection. Times are
 * the framework clock's.
 */
@Injectable({ deps: [MongoConnection, Clock, ApplicationContext, Logger], effect: "writes-db" })
export class MongoRootExecutionQueueRepository extends RootExecutionQueueRepository {
  /** What this store keeps and what an erasure does to it (agbossjs/agboss#1470). */
  static readonly dataMap: DataMap = ROOT_EXECUTION_QUEUE_DATA_MAP;

  /** Executes the data map's erasure for the scope (agbossjs/agboss#1471): a keyed row is tombstoned, any other deleted. */
  readonly eraseData = erasedRootQueue(() => this.connection);

  /** Whether the queue still holds a row of the ended tree an erasure would act on (agbossjs/agboss#1689): one `findOne`. */
  holdsDataOf(tree: {
    readonly tenantId: string;
    readonly rootExecutionId: string;
    readonly executionIds: readonly string[];
    readonly threadId?: string | undefined;
  }): Promise<boolean> {
    return holdsDataByMap(this.connection.db, ROOT_EXECUTION_QUEUE_DATA_MAP, tree);
  }

  constructor(
    private readonly connection: MongoConnection,
    private readonly clock: Clock,
    private readonly applicationContext: ApplicationContext,
    private readonly logger: Logger,
  ) {
    super();
  }

  get #queue(): Collection<RootDocument> {
    return this.connection.db.collection<RootDocument>(Collections.RootExecutionQueue);
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  enqueue(root: QueuedRootExecution): Promise<EnqueueRootOutcome> {
    return enqueuedRoot(this.connection, root, this.clock.now());
  }

  async findByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
  ): Promise<QueuedRootExecution | undefined> {
    const found = await this.#queue.findOne({ _id: idOf(tenantId, executionId) });
    return found === null ? undefined : rootOf(found);
  }

  claimNextQueued(
    ...[eligibility, codecs]: Parameters<RootExecutionQueueRepository["claimNextQueued"]>
  ): Promise<QueuedRootExecution | undefined> {
    const claim = { instanceId: this.applicationContext.instanceId, at: this.clock.now() };
    return claimedRoot(this.#queue, claim, eligibility, codecs);
  }

  override codecBlocked(
    ...[codecs, limit]: Parameters<NonNullable<RootExecutionQueueRepository["codecBlocked"]>>
  ): ReturnType<NonNullable<RootExecutionQueueRepository["codecBlocked"]>> {
    return codecBlockedOf(this.#queue, codecs, limit);
  }

  requeueIfClaimed(tenantId: string, executionId: string, claimedAt: Date): Promise<boolean> {
    return this.#updated(
      { _id: idOf(tenantId, executionId), status: ExecutionRecordStatus.Running, claimedAt },
      { status: ExecutionRecordStatus.Queued, instanceId: null, claimedAt: null },
    );
  }

  completeIfClaimed(
    tenantId: string,
    executionId: string,
    claimedAt: Date,
    status: ExecutionRecordStatus,
  ): Promise<boolean> {
    return this.#updated(
      { _id: idOf(tenantId, executionId), status: ExecutionRecordStatus.Running, claimedAt },
      { status, endedAt: this.clock.now() },
    );
  }

  completeByTenantIdAndExecutionId(
    tenantId: string,
    executionId: string,
    status: ExecutionRecordStatus,
  ): Promise<boolean> {
    return this.#updated(
      {
        _id: idOf(tenantId, executionId),
        status: ExecutionRecordStatus.Running,
        instanceId: this.applicationContext.instanceId,
      },
      { status, endedAt: this.clock.now() },
    );
  }

  /** `true` when the one update of `set` matched exactly the row `filter` names. */
  async #updated(filter: Filter<RootDocument>, set: Partial<RootDocument>): Promise<boolean> {
    return (await this.#queue.updateOne(filter, { $set: set })).matchedCount === 1;
  }

  withdrawQueuedByThread(
    tenantId: string,
    threadId: string,
  ): Promise<readonly QueuedRootExecution[]> {
    return withdrawnWhere(this.connection, { tenantId, threadId }, this.clock.now());
  }

  async withdrawQueuedByExecutionId(tenantId: string, executionId: string): Promise<boolean> {
    const gone = await withdrawnWhere(this.connection, { tenantId, executionId }, this.clock.now());
    return gone.length === 1;
  }

  releasePinnedBuildForExperiment(experimentId: string): Promise<number> {
    return this.connection.inTransaction(async ({ db, session }) => {
      const queue = db.collection<RootDocument>(Collections.RootExecutionQueue);
      const queued = { experimentId, status: ExecutionRecordStatus.Queued };
      const shadows = await queue.deleteMany({ ...queued, isShadowDryRun: true }, { session });
      const pinned = await queue.updateMany(queued, { $set: { targetBuildId: null } }, { session });
      return shadows.deletedCount + pinned.matchedCount;
    });
  }

  findRunningByStatus(limit: number, after?: string): Promise<RunningRootPage> {
    return runningPageOf(this.#queue, limit, after);
  }

  /** The sweep: first what an older version's erasure left here (`erase-late.ts`), whatever the cutoff; then the expired roots. */
  async deleteExpiredBefore(cutoff: Date): Promise<number> {
    const late = await finishedRootQueue(this.connection, this.logger, this.clock);
    const removed = await this.#queue.deleteMany({
      endedAt: { $type: "date", $lt: cutoff },
      $or: [
        { idempotencyKeyDigest: null },
        { idempotencyExpiresAt: { $type: "date", $lte: cutoff } },
      ],
    });
    return late + removed.deletedCount;
  }

  countByStatus(): Promise<RootExecutionQueueCounts> {
    return countsOf(this.#queue);
  }

  /**
   * Wakes `onQueued` whenever any instance queues a root: a change stream on the collection, every document that becomes `queued`
   * (inserted so, or put back by a lost claim's requeue). A connection that dies silently is noticed within the watch liveness
   * bound, a warning (`root-queue.watch-connection-lost`), a new stream and one wake-up.
   */
  override watchQueued(onQueued: () => void): Promise<ChildExecutionQueueWatch> {
    const warn = (message: string): void => {
      this.logger.write({
        level: LogLevel.Warn,
        code: "root-queue.watch-connection-lost",
        message,
        time: this.clock.now(),
      });
    };
    return MongoQueueWatch.open(
      this.connection,
      this.clock,
      warn,
      onQueued,
      Collections.RootExecutionQueue,
    );
  }
}
