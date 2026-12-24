import {
  Clock,
  ExecutionStreamRepository,
  Injectable,
  Logger,
  type DataMap,
  type ExecutionStreamAppendOptions,
  type ExecutionStreamSlice,
  type ExecutionStreamTreeKey,
  type ExecutionStreamWatch,
  type SequencedExecutionEvent,
} from "@agboss/core";
import type { EndedTree, ExecutionTree } from "@agboss/core/stores";
import { MongoConnection } from "../connection/mongodb-connection.js";
import { EXECUTION_STREAM_DATA_MAP } from "./erasure/data-maps-queue.js";
import { erasingBy } from "./erasure/erase-by-map.js";
import { finishedStreams } from "./erasure/erase-late.js";
import { holdsDataByMap } from "./erasure/holds-data.js";
import { appendedBatch } from "./execution-stream/stream-append.js";
import { readAfterIn } from "./execution-stream/stream-reads.js";
import { deletedExpired } from "./execution-stream/stream-sweep.js";
import { MongoStreamWatches } from "./execution-stream/stream-watch.js";
import { idOf } from "./keys.js";

/** The ring buffer's cap, checked: a whole number of 1 or more. */
const checkedMax = (max: number): number => {
  if (!Number.isSafeInteger(max) || max < 1)
    throw new RangeError("maxEventsPerTree is a whole number of 1 or more");
  return max;
};

/** A cursor or a page size, checked: a whole number of `least` or more. */
const checkedCount = (name: string, value: number, least: number): number => {
  if (!Number.isSafeInteger(value) || value < least)
    throw new RangeError(`${name} is a whole number of ${String(least)} or more`);
  return value;
};

/**
 * `ExecutionStreamRepository` on MongoDB (agbossjs/agboss#1613): a head per tree (`agboss_execution_stream_heads`, the sequence
 * counter and the ring buffer's first sequence) and one document per event (`agboss_execution_stream_events`, the event as its JSON
 * text beside the fields an erasure and a reader select by). `appendBatch` is one transaction — the erased check, the head, the
 * inserts, the trim and the head's write — so two writers (two instances) never get one sequence and a tree erased in between is
 * never written; `readAfter` reads the erased check, the head and the events in one. `watchTree` is a change stream of the
 * instance on the heads, shared by its readers. Listed in the `MongoDriver`'s stores.
 */
@Injectable({ deps: [MongoConnection, Clock, Logger], effect: "writes-db" })
export class MongoExecutionStreamRepository extends ExecutionStreamRepository {
  /** What this store keeps and what an erasure does to it (agbossjs/agboss#1470). */
  static readonly dataMap: DataMap = EXECUTION_STREAM_DATA_MAP;

  /** Executes the data map's erasure for the scope (agbossjs/agboss#1471). */
  readonly eraseData = erasingBy(() => this.connection, EXECUTION_STREAM_DATA_MAP);

  readonly #watches: MongoStreamWatches;

  constructor(
    private readonly connection: MongoConnection,
    private readonly clock: Clock,
    private readonly logger: Logger,
  ) {
    super();
    this.#watches = new MongoStreamWatches(connection, clock, logger);
  }

  /** Whether the streams still hold a document of the ended tree an erasure would act on (agbossjs/agboss#1689). */
  holdsDataOf(tree: {
    readonly tenantId: string;
    readonly rootExecutionId: string;
    readonly executionIds: readonly string[];
    readonly threadId?: string | undefined;
  }): Promise<boolean> {
    return holdsDataByMap(this.connection.db, EXECUTION_STREAM_DATA_MAP, tree);
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  async appendBatch(
    tree: ExecutionStreamTreeKey,
    events: readonly Omit<SequencedExecutionEvent, "sequence">[],
    options: ExecutionStreamAppendOptions,
  ): Promise<number> {
    return await appendedBatch(this.connection, {
      tree,
      events,
      max: checkedMax(options.maxEventsPerTree),
      options,
    });
  }

  async readAfter(
    tree: ExecutionTree,
    afterSequence: number,
    limit: number,
  ): Promise<ExecutionStreamSlice | undefined> {
    checkedCount("afterSequence", afterSequence, 0);
    checkedCount("limit", limit, 1);
    return await readAfterIn(this.connection, tree, afterSequence, limit);
  }

  /** The sweep: first what an older version's erasure left here (`erase-late.ts`), whatever the cutoff; then the expired streams. */
  async deleteExpired(cutoff: Date, isEnded: EndedTree): Promise<number> {
    const late = await finishedStreams(this.connection, this.logger, this.clock);
    return late + (await deletedExpired(this.connection, cutoff, isEnded));
  }

  override watchTree(tree: ExecutionTree, onChanged: () => void): Promise<ExecutionStreamWatch> {
    return this.#watches.watch(idOf(tree.tenantId, tree.rootExecutionId), onChanged);
  }
}
