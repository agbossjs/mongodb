/**
 * The collections of the MongoDB stores (agbossjs/agboss#527), one name per kind of document. Every
 * collection is created by the migration (`migrateMongodb`) with the simple (binary) collation, so a key is compared
 * byte for byte — `Zoë-17`, `Zoe-17` and `Zoë-17` are three keys, never one.
 */
export const Collections = {
  /**
   * The schema's version (agbossjs/agboss#891): one document, `{ _id: "agboss", version }`, written
   * by the migration once its collections and indexes are made, read by every start.
   */
  SchemaVersion: "agboss_schema",
  /** One document per tree: its latest lease (`ExecutionLeaseRepository`). */
  ExecutionLeases: "agboss_execution_leases",
  /**
   * One document per tree (agbossjs/agboss#1336): its marks — cancel, stop, pause, hold, erasure —, which
   * no lease operation writes.
   */
  TreeFences: "agboss_tree_fences",
  /** One durable erasure request per document (agbossjs/agboss#1469, #1471). */
  ErasureJobs: "agboss_erasure_jobs",
  /** The block an unfinished erasure of a tenant, owner or thread holds: it refuses a start with those keys. */
  ErasureBlocks: "agboss_erasure_blocks",
  /** An anonymised actor of a tenant by the one-way lookup hash of its id, with its pseudonym (never the id). */
  ActorRewrites: "agboss_actor_rewrites",
  /**
   * Who owns a thread (agbossjs/agboss#1471): one document per tenant and thread, written once by the first claim that names an
   * owner and never changed; the record an owner's erasure selects its threads by, whether or not the thread has a record yet.
   */
  ThreadOwners: "agboss_thread_owners",
  /**
   * The markers an anonymisation and a guarded write meet on (#1471): one document per tenant and bucket of actor ids, written by
   * both, so a write that began before a rewrite was recorded conflicts with it and runs again on a snapshot that holds it.
   */
  ActorMarkers: "agboss_actor_markers",
  /** One document per execution id ever handed out (agbossjs/agboss#591): never removed. */
  ExecutionIds: "agboss_execution_ids",
  /** One document per lease scope: the highest token that wrote it (#500). */
  FencedEffectMarks: "agboss_fenced_effect_marks",
  /** One document per fenced effect key: its stored result (#500, #508). */
  FencedEffectResults: "agboss_fenced_effect_results",
  /** One document per key a fenced effect or an outbound call is writing: the lock of its row. */
  FencedKeyLocks: "agboss_fenced_key_locks",
  /** One document per intent of a call that leaves the system (agbossjs/agboss#505). */
  OutboundCalls: "agboss_outbound_calls",
  /** The audit log (#501): one document per event, never changed. */
  ExecutionAuditLog: "agboss_execution_lease_events",
  /** Threads with their owners (#265 S30). */
  Threads: "agboss_threads",
  /** One record per execution, in the order appended. */
  ExecutionRecords: "agboss_execution_records",
  /**
   * The resume snapshots (agbossjs/agboss#1465), one document per `(application, snapshotHash)`: the
   * text a build saved, kept once however many builds name it. Replaces 0.1.1's config versions.
   */
  Snapshots: "agboss_snapshots",
  /** One document per `(application, buildId)`: its snapshot, its rank (`buildSequence`) and its workflows' config hashes. */
  Builds: "agboss_builds",
  /** One liveness document per `(application, instanceId)`: the build it runs and its last beat. */
  BuildInstances: "agboss_build_instances",
  /** One document per root execution: the build that started it and the one that took it last. */
  ExecutionBuilds: "agboss_execution_builds",
  /** The documents a stamp and a snapshot sweep both write, so a sweep never meets a start unserialised. */
  BuildGuards: "agboss_build_guards",
  /** Conversation memory summaries (#77). */
  ExecutionSummaries: "agboss_execution_summaries",
  /** The permanent log of resolved pauses. */
  PauseAnswers: "agboss_pause_answers",
  /** One document per key of a tree (`ExecutionTreeRepository`). */
  ExecutionTreeKeys: "agboss_execution_tree_keys",
  /** One paused run per thread of a tenant. */
  PausedExecutions: "agboss_paused_executions",
  /** One document per pause (#267 S35). */
  Pauses: "agboss_pauses",
  /**
   * One mailbox per pause and receiver (schema 2, #938): its notices in the order written, and the
   * delivery's state.
   */
  PauseNotices: "agboss_pause_notices",
  /** The children queued for any instance (#333). */
  ChildExecutionQueue: "agboss_child_execution_queue",
  /**
   * The roots `app.enqueue` accepted (agbossjs/agboss#1614, ADR-0045): one document per root, `_id` its tenant and execution id,
   * claimed by `findOneAndUpdate` in the order queued.
   */
  RootExecutionQueue: "agboss_root_execution_queue",
  /**
   * The execution streams (agbossjs/agboss#1613): one head per tree, `_id` its tenant and root execution id — the sequence counter
   * (`lastSeq`), the ring buffer's first sequence, whether the tree ended and when its stream may go.
   */
  ExecutionStreamHeads: "agboss_execution_stream_heads",
  /** The events of the streams, `_id` the tree and the sequence: the ring buffer. */
  ExecutionStreamEvents: "agboss_execution_stream_events",
  /** One counter per budget, scope, scope key and period (agbossjs/agboss#483). */
  CostCounters: "agboss_cost_counters",
  /** The last `maxSpend()` read per budget, scope and scope key. */
  CostMaxSpend: "agboss_cost_max_spend",
  /**
   * One document per spend saved under its `ledgerId` (agbossjs/agboss#727): counted once, dated by
   * its `madeAt`; and the pruning mark (agbossjs/agboss#771), its `_id` `\u0000pruned-before`.
   */
  CostEntries: "agboss_cost_entries",
  /** One document per kept root execution (agbossjs/agboss#483). */
  ExecutionHistory: "agboss_execution_history",
  /** One document per rate-limit key: its slots. */
  RateLimitSlots: "agboss_rate_limit_slots",
  /** One document per rate-limit window: its buckets. */
  RateLimitWindows: "agboss_rate_limit_windows",
  /** One document per paused provider (a 429, an open breaker). */
  RateLimitPauses: "agboss_rate_limit_pauses",
  /** One document per trusted mesh request (agbossjs/agboss#483). */
  MeshRequests: "agboss_mesh_requests",
  /**
   * One document per A2A task an application serves (agbossjs/agboss#824), `_id` its tenant and
   * task id: shared by the instances.
   */
  A2ATasks: "agboss_a2a_tasks",
  /** One document per accepted A2A message, `_id` its tenant, owner and message id (#824). */
  A2AMessages: "agboss_a2a_messages",
  /**
   * One document per accepted direct A2A message (agbossjs/agboss#860), `_id` its tenant, owner and
   * message id — its id claimed in `A2AMessages`, a claim of no task (`taskId` `""`).
   */
  A2ADirectMessages: "agboss_a2a_direct_messages",
  /**
   * The status history of a thread (agbossjs/agboss#1341d): one document per change, `_id` the
   * thread's tenant, id and `seq`, written in the very transaction of the change — a lease's mark
   * or a record's status write.
   */
  ThreadStatusTransitions: "agboss_thread_status_transitions",
  /** LangGraph's checkpoints. */
  Checkpoints: "agboss_checkpoints",
  /** LangGraph's pending writes of a checkpoint. */
  CheckpointWrites: "agboss_checkpoint_writes",
  /** The sequences that order what is read "in the order appended". */
  Sequences: "agboss_sequences",
} as const;

/** One collection's name. */
export type CollectionName = (typeof Collections)[keyof typeof Collections];
