import {
  ApplicationContext,
  Clock,
  ExecutionRecordRepository,
  ExecutionRecordStatus,
  IdGenerator,
  AllowInProcessState,
  Injectable,
  type BuildStore,
  type NewSummary,
  type NewThread,
  type NewTurn,
  type PauseAnswerRecord,
  type Summary,
  type ThreadStatusTransition,
  type Turn,
  type TurnOutcome,
  ExecutionError,
} from "@agboss/core";
import * as Actors from "./actors/actor-anonymise.js";
import {
  idGeneratorNameOf,
  type EndedTree,
  type ExecutionRecordStatusQuery,
  type Page,
  type StatusContext,
} from "@agboss/core/stores";
import { MongoConnection } from "../connection/mongodb-connection.js";
import { MongoBuildStore } from "./builds/build-store.js";
import { pauseAnswerOfJson } from "./framework-json.js";
import { completeUnlessInterrupted } from "./records/record-interrupt.js";
import * as memories from "./records/record-memory.js";
import * as reads from "./records/record-reads.js";
import { deleteIdleThreads, type IdleResume } from "./records/record-idle.js";
import * as threads from "./records/record-threads.js";
import { appendRecordIfRunAbsent } from "./records/record-append-once.js";
import { pruneThread } from "./records/record-prune.js";
import * as writes from "./records/record-writes.js";
import { forgottenStatus, historyOf } from "./status-log.js";
import type { DataMap } from "@agboss/core";
import { EXECUTION_RECORD_DATA_MAP } from "./erasure/data-maps-records.js";
import { erasingBy } from "./erasure/erase-by-map.js";

type PruneArguments = Parameters<ExecutionRecordRepository["pruneThreadTurns"]>;

/** How many minted ids a new thread tries before it gives up (agbossjs/agboss#550). */
const MINTED_THREAD_TRIES = 100;

/**
 * `ExecutionRecordRepository` on MongoDB (#265 S30, agbossjs/agboss#527): threads with their owners
 * (`_id` the tenant and thread id: a thread id is created once), one record per execution in the
 * order appended (`seq`, the records' sequence — never a client's clock), scores, memory summaries,
 * config snapshots and the permanent log of resolved pauses — so recovery on any instance finds the
 * roots a dead one left `running`, and `--thread` reads earlier turns. Every write is one command;
 * the status write that must not land late is a compare-and-set (`completeIfStatus`: an update
 * filtered on the expected status). Times are the `Clock`'s, a new thread's id the
 * `IdGenerator`'s (#313). Provided by `MongoDriver` (`MONGODB_STORES`); subclassed
 * through public tokens only:
 * `deps: [MongoConnection, Clock, ApplicationContext, IdGenerator]`.
 */
@AllowInProcessState({
  reason:
    "the idle sweep's resume cursor per workflow is a hint of this process only: a look that starts without it reads from the oldest, so no thread is lost",
})
@Injectable({
  deps: [MongoConnection, Clock, ApplicationContext, IdGenerator],
  effect: "writes-db",
})
export class MongoExecutionRecordRepository extends ExecutionRecordRepository {
  /** What this store keeps and what an erasure does to it (agbossjs/agboss#1470). */
  static readonly dataMap: DataMap = EXECUTION_RECORD_DATA_MAP;

  /** Executes the data map's erasure for the scope (agbossjs/agboss#1471). */
  readonly eraseData = erasingBy(() => this.connection, EXECUTION_RECORD_DATA_MAP);

  /** The key the write guard of the actor-bearing documents works under (#1471). */
  readonly bindActorKeyring = Actors.bindingActorKeyring(() => this.connection);

  /** Replaces the actor in the tenant's documents that name it (#1471): the rewrite recorded first. */
  readonly anonymiseActor = Actors.anonymisingActors(() => this.connection, "records");

  /** Where the last look of each workflow's idle sweep stopped (decision 61): a look goes on from there. */
  readonly #idleResume: IdleResume = new Map();

  constructor(
    private readonly connection: MongoConnection,
    private readonly clock: Clock,
    applicationContext: ApplicationContext,
    private readonly idGenerator: IdGenerator,
  ) {
    super();
    this.builds = new MongoBuildStore(connection, clock);
  }

  /** The snapshots, the builds, their liveness and the build each root execution rests under (agbossjs/agboss#1465). */
  readonly builds: BuildStore;

  ping(): Promise<void> {
    return this.connection.ping();
  }

  /**
   * A new thread (agbossjs/agboss#550): a caller's own id is kept as it is (the first one keeps it);
   * a minted one the tenant has already — an `IdGenerator` that repeats its ids — is never handed
   * out: the next one is minted, at most `MINTED_THREAD_TRIES` times, then `ExecutionError.ThreadIdsExhausted`
   * (agbossjs/agboss#613).
   */
  async createThread(thread: NewThread): Promise<string> {
    if (thread.threadId !== undefined) {
      await threads.createOwnThread(this.connection.db, thread, thread.threadId, this.clock.now());
      return thread.threadId;
    }
    for (let tries = 0; tries < MINTED_THREAD_TRIES; tries += 1) {
      const id = this.idGenerator.newThreadId();
      if (await threads.createThread(this.connection.db, thread, id, this.clock.now())) return id;
    }
    // agbossjs/agboss#613: the core's typed refusal, naming the project's generator class
    throw new ExecutionError.ThreadIdsExhausted({
      generator: idGeneratorNameOf(this.idGenerator),
      tries: MINTED_THREAD_TRIES,
    });
  }
  async hasThread(workflow: string, tenantId: string, threadId: string): Promise<boolean> {
    return (await this.threadOwner(workflow, tenantId, threadId)) !== undefined;
  }
  threadOwner(
    workflow: string,
    tenantId: string,
    threadId: string,
  ): Promise<{ readonly owner: string | undefined; readonly isSwept?: true } | undefined> {
    return threads.threadOwnerOf(this.connection.db, workflow, tenantId, threadId);
  }
  append(record: NewTurn, context?: StatusContext): Promise<Turn> {
    return writes.appendRecord(this.connection, record, { now: this.clock.now(), context });
  }
  appendIfRunAbsent(
    record: NewTurn,
    context?: StatusContext,
  ): ReturnType<ExecutionRecordRepository["appendIfRunAbsent"]> {
    return appendRecordIfRunAbsent(this.connection, record, { now: this.clock.now(), context });
  }
  pruneThreadTurns(
    ...[tenantId, threadId, keepLatest, compactions = [], isPinned]: PruneArguments
  ): Promise<number> {
    const options = { compactions, ...(isPinned === undefined ? {} : { isPinned }) };
    return pruneThread(this.connection, { tenantId, threadId }, keepLatest, options);
  }
  async complete(id: string, outcome: TurnOutcome, context?: StatusContext): Promise<void> {
    await writes.completeRecord(this.connection, id, outcome, { now: this.clock.now(), context });
  }
  completeIfStatus(
    id: string,
    expected: ExecutionRecordStatus,
    outcome: TurnOutcome,
    context?: StatusContext,
  ): Promise<boolean> {
    return writes.completeRecord(this.connection, id, outcome, {
      now: this.clock.now(),
      expected,
      context,
    });
  }
  completeUnlessInterrupted(
    id: string,
    outcome: TurnOutcome,
    context?: StatusContext,
  ): Promise<boolean> {
    const write = { now: this.clock.now(), context };
    return completeUnlessInterrupted(this.connection, id, outcome, write);
  }
  statusHistory(tenantId: string, threadId: string): Promise<readonly ThreadStatusTransition[]> {
    return historyOf(this.connection.db, { tenantId, threadId });
  }
  forgetStatusHistory(tenantId: string, threadId: string): Promise<void> {
    return forgottenStatus(this.connection.db, { tenantId, threadId });
  }
  deleteIdleThreads(cutoffs: ReadonlyMap<string, Date>, isEnded: EndedTree): Promise<number> {
    return deleteIdleThreads(this.connection, cutoffs, isEnded, this.#idleResume);
  }
  lastTurns(tenantId: string, threadId: string, limit: number): Promise<Turn[]> {
    return reads.lastRecordsOf(this.connection.db, tenantId, threadId, limit);
  }
  findByTenantIdAndRunId(tenantId: string, runId: string): Promise<Turn | undefined> {
    return reads.recordByRunIdOf(this.connection.db, tenantId, runId);
  }
  byIds(ids: readonly string[]): Promise<Turn[]> {
    return reads.recordsByIds(this.connection.db, ids);
  }
  findByStatus(query: ExecutionRecordStatusQuery): Promise<Page<Turn>> {
    return reads.statusPageOf(this.connection.db, query);
  }
  uncovered(tenantId: string, threadId: string, memory: string): Promise<Turn[]> {
    return memories.uncoveredRecords(this.connection.db, tenantId, threadId, memory);
  }
  before(tenantId: string, threadId: string, turnId: string, limit: number): Promise<Turn[]> {
    return memories.recordsBefore(this.connection.db, tenantId, threadId, turnId, limit);
  }
  turnNumber(tenantId: string, threadId: string, turnId: string): Promise<number> {
    return memories.turnNumberOf(this.connection.db, tenantId, threadId, turnId);
  }
  addSummary(summary: NewSummary): Promise<Summary> {
    return memories.addSummary(this.connection.db, summary, this.clock.now());
  }
  latestSummaries(
    tenantId: string,
    threadId: string,
    memory: string,
    limit: number,
  ): Promise<Summary[]> {
    return memories.latestSummariesOf(this.connection.db, tenantId, threadId, memory, limit);
  }
  summaryCount(tenantId: string, threadId: string, memory: string): Promise<number> {
    return memories.summaryCountOf(this.connection.db, tenantId, threadId, memory);
  }
  savePauseAnswer(
    tenantId: string,
    rootExecutionId: string,
    answer: PauseAnswerRecord,
  ): Promise<void> {
    return writes.savePauseAnswer(this.connection, tenantId, rootExecutionId, answer);
  }
  markPauseAnswerNotTaken(
    tenantId: string,
    rootExecutionId: string,
    answer: PauseAnswerRecord,
  ): Promise<void> {
    return writes.markPauseAnswerNotTaken(this.connection, tenantId, rootExecutionId, answer);
  }

  async findPauseAnswersByTenantIdAndRootExecutionId(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<PauseAnswerRecord[]> {
    const texts = await writes.pauseAnswerTextsOf(this.connection.db, tenantId, rootExecutionId);
    return texts.map((text) => pauseAnswerOfJson(text, { executionId: rootExecutionId }));
  }
}
