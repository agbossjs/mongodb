import { Injectable } from "@agboss/core";
import type { RunnableConfig } from "@langchain/core/runnables";
import {
  BaseCheckpointSaver,
  copyCheckpoint,
  type ChannelVersions,
  type Checkpoint,
  type CheckpointListOptions,
  type CheckpointMetadata,
  type CheckpointTuple,
  type PendingWrite,
} from "@langchain/langgraph-checkpoint";
import { Binary, type Collection } from "mongodb";
import { Collections } from "../connection/collections.js";
import { MongoConnection } from "../connection/mongodb-connection.js";
import {
  checkpointOf,
  configOf,
  keyOf,
  listFilterOf,
  matchesMetadata,
  metadataOf,
  StoredCheckpoint,
  StoredWrite,
  type CheckpointDocument,
  type PendingWrites,
  type WriteDocument,
} from "./checkpoints/checkpoint-documents.js";
import { idOf } from "./keys.js";
import { latestDocumentOf } from "./checkpoints/latest-checkpoint.js";
import { writeOperationsOf } from "./checkpoints/write-operations.js";
import { nextSequence } from "./sequence.js";
import type { DataMap } from "@agboss/core";
import { stepOf, type LatestByStepCheckpointSaver } from "@agboss/core/stores";
import { CHECKPOINT_DATA_MAP } from "./erasure/data-maps-trees.js";
import { assertNotErased } from "./erasure/erasure-guard.js";
import { erasingBy } from "./erasure/erase-by-map.js";

/** `checkpoint` (a copy) with `newVersions` laid over its channel versions. */
const withVersions = (checkpoint: Checkpoint, newVersions: ChannelVersions): Checkpoint => ({
  ...checkpoint,
  channel_versions: { ...checkpoint.channel_versions, ...newVersions },
});

/**
 * LangGraph's `BaseCheckpointSaver` on MongoDB (#265 S32, agbossjs/agboss#527): checkpoints and
 * pending writes, serialized by `this.serde`, each tagged with its run's tenant (#261), in the
 * stores' database on the instance's client. `put` is one replace (upsert) of the checkpoint's
 * document; `putWrites` writes a task's writes in one transaction — a regular write kept as first
 * written, a special one (an error, an interrupt) replacing its own —, in the order given (`seq`
 * of the call, then the write's place). Listed in `@Application({ providers })` with
 * `MongoPausedExecutionRepository`, a pause survives a restart and is resumed on any instance;
 * recovery continues a `running` tree from its last checkpoint.
 */
@Injectable({ deps: [MongoConnection], effect: "writes-db" })
export class MongoCheckpointSaver
  extends BaseCheckpointSaver
  implements LatestByStepCheckpointSaver
{
  /** What this store keeps and what an erasure does to it (agbossjs/agboss#1470). */
  static readonly dataMap: DataMap = CHECKPOINT_DATA_MAP;

  /** Executes the data map's erasure for the scope (agbossjs/agboss#1471). */
  readonly eraseData = erasingBy(() => this.connection, CHECKPOINT_DATA_MAP);

  constructor(private readonly connection: MongoConnection) {
    super();
  }

  get #checkpoints(): Collection<CheckpointDocument> {
    return this.connection.db.collection<CheckpointDocument>(Collections.Checkpoints);
  }

  get #writes(): Collection<WriteDocument> {
    return this.connection.db.collection<WriteDocument>(Collections.CheckpointWrites);
  }

  /** One `ping` (#300): what `app.checkReadiness()` asks of the checkpoint saver. */
  ping(): Promise<void> {
    return this.connection.ping();
  }

  async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const { threadId, namespace, checkpointId } = keyOf(config, "getTuple");
    const found = await this.#checkpoints.findOne(
      { threadId, namespace, ...(checkpointId === undefined ? {} : { checkpointId }) },
      { sort: { checkpointId: -1 } },
    );
    return found === null ? undefined : this.#tupleOf(StoredCheckpoint.parse(found));
  }

  /** The checkpoint of the thread and namespace newest by `(step, id)`: one index read (#962). */
  async latestByStep(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const found = await latestDocumentOf(
      this.#checkpoints,
      this.serde,
      keyOf(config, "latestByStep"),
    );
    return found === null ? undefined : this.#tupleOf(StoredCheckpoint.parse(found));
  }

  async *list(
    config: RunnableConfig,
    options: CheckpointListOptions = {},
  ): AsyncGenerator<CheckpointTuple> {
    const cursor = this.#checkpoints.find(listFilterOf(config, options)).sort({ checkpointId: -1 });
    let left = options.limit ?? Number.POSITIVE_INFINITY;
    for await (const found of cursor) {
      if (left <= 0) break;
      const tuple = await this.#tupleOf(StoredCheckpoint.parse(found));
      if (!matchesMetadata(tuple, options)) continue;
      left -= 1;
      yield tuple;
    }
    await cursor.close();
  }

  /**
   * LangGraph's full signature (agbossjs/agboss#891): `newVersions` are the channel versions this
   * checkpoint changed. The whole checkpoint is written as one document, its `channel_versions`
   * with `newVersions` laid over them — LangGraph's are already among them, so it is the checkpoint
   * as given; a version a caller passed only there is kept too.
   */
  async put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
    newVersions: ChannelVersions,
  ): Promise<RunnableConfig> {
    const { tenantId, threadId, rootId, namespace, checkpointId: parentId } = keyOf(config, "put");
    const [[checkpointType, dumped], [metadataType, dumpedMetadata]] = await Promise.all([
      this.serde.dumpsTyped(withVersions(copyCheckpoint(checkpoint), newVersions)),
      this.serde.dumpsTyped(metadata),
    ]);
    const _id = idOf(threadId, namespace, checkpoint.id);
    // the erased check and the write are one transaction (#1471, D25): an erased tree takes no checkpoint
    await this.connection.inTransaction(async ({ db, session }) => {
      await assertNotErased(db, session, { tenantId, rootExecutionId: rootId }, "putCheckpoint");
      await this.#checkpoints.replaceOne(
        { _id },
        {
          ...{ tenantId, threadId, rootId, namespace, checkpointId: checkpoint.id },
          parentCheckpointId: parentId ?? null,
          ...{ checkpointType, checkpoint: new Binary(dumped) },
          ...{ metadataType, metadata: new Binary(dumpedMetadata) },
          step: stepOf(metadata),
        },
        { upsert: true, session },
      );
    });
    // a thread of another root names it in the config it gives back, so the next `put` and the writes
    // of the checkpoint keep the tree they belong to (`deleteThread` finds them by it, #1321d)
    const named = configOf(threadId, namespace, checkpoint.id);
    return rootId === threadId
      ? named
      : { configurable: { ...named.configurable, root_execution_id: rootId } };
  }

  async putWrites(config: RunnableConfig, writes: PendingWrite[], taskId: string): Promise<void> {
    const { tenantId, threadId, rootId, namespace, checkpointId } = keyOf(config, "putWrites");
    if (checkpointId === undefined)
      throw new Error("MongoCheckpointSaver.putWrites: the config has no checkpoint_id");
    if (writes.length === 0) return;
    const seq = await nextSequence(this.connection.db, Collections.CheckpointWrites);
    const operations = await writeOperationsOf(
      this.serde,
      { tenantId, threadId, rootId, namespace, checkpointId },
      taskId,
      seq,
      writes,
    );
    await this.connection.inTransaction(async ({ db, session }) => {
      await assertNotErased(
        db,
        session,
        { tenantId, rootExecutionId: rootId },
        "putCheckpointWrites",
      );
      await this.#writes.bulkWrite(operations, { session, ordered: true });
    });
  }

  /**
   * Deletes a tree's checkpoints (agbossjs/agboss#1321d): the thread `rootExecutionId` and every
   * thread whose stored `rootId` is it — never a range or a prefix of thread ids, so no id can reach
   * another tree's documents (`<id>x`, `<id>0/child/…` stay). The pending writes, then the
   * checkpoints: no transaction, so a tree of any size goes.
   */
  async deleteThread(rootExecutionId: string): Promise<void> {
    const tree = { $or: [{ rootId: rootExecutionId }, { threadId: rootExecutionId }] };
    await this.#writes.deleteMany(tree);
    await this.#checkpoints.deleteMany(tree);
  }

  async #tupleOf(stored: StoredCheckpoint): Promise<CheckpointTuple> {
    const checkpoint = checkpointOf(
      await this.serde.loadsTyped(stored.checkpointType, stored.checkpoint),
    );
    const metadata = metadataOf(await this.serde.loadsTyped(stored.metadataType, stored.metadata));
    const tuple: CheckpointTuple = {
      config: configOf(stored.threadId, stored.namespace, stored.checkpointId),
      checkpoint,
      metadata,
      pendingWrites: await this.#pendingWritesOf(stored),
    };
    return stored.parentCheckpointId === null
      ? tuple
      : {
          ...tuple,
          parentConfig: configOf(stored.threadId, stored.namespace, stored.parentCheckpointId),
        };
  }

  async #pendingWritesOf(stored: StoredCheckpoint): Promise<PendingWrites> {
    const { threadId, namespace, checkpointId } = stored;
    const found = await this.#writes
      .find({ threadId, namespace, checkpointId })
      .sort({ seq: 1, position: 1 })
      .toArray();
    return Promise.all(
      found.map(async (one): Promise<PendingWrites[number]> => {
        const write = StoredWrite.parse(one);
        return [
          write.taskId,
          write.channel,
          await this.serde.loadsTyped(write.valueType, write.value),
        ];
      }),
    );
  }
}
