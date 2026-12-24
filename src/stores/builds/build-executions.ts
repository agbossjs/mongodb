import type { BuildStamp, BuildStore, Clock, ExecutionBuild, StampOutcome } from "@agboss/core";

import type { ClientSession, Collection, Db } from "mongodb";

import { Collections } from "../../connection/collections.js";
import type { MongoConnection } from "../../connection/mongodb-connection.js";
import { idOf } from "../keys.js";
import { executionBuildOf, type ExecutionBuildDocument } from "./build-documents.js";

/** How many guard documents a stamp spreads over: a sweep writes all of them, a stamp one. */
export const GUARD_SHARDS = 16;

/** One guard document: the stamps and the sweep of an application meet on it. */
interface GuardDocument {
  _id: string;
  touches: number;
}

/** A stable shard of a root: its characters summed, not its hash (no entropy is needed to spread). */
const shardOf = (tenantId: string, rootExecutionId: string): number => {
  const text = `${tenantId}\u0000${rootExecutionId}`;
  let sum = 0;
  for (let at = 0; at < text.length; at += 1) sum += text.charCodeAt(at);
  return sum % GUARD_SHARDS;
};

/**
 * The executions' side of the build store (agbossjs/agboss#1465): the identity each root rests under, the resting
 * executions and the snapshot sweep. The base of `MongoBuildStore`. */
export abstract class MongoBuildExecutions implements Pick<
  BuildStore,
  "stampExecution" | "executionBuild" | "forgetExecutionBuilds"
> {
  constructor(
    protected readonly connection: MongoConnection,
    protected readonly clock: Pick<Clock, "now">,
  ) {}

  get #executions(): Collection<ExecutionBuildDocument> {
    return this.connection.db.collection<ExecutionBuildDocument>(Collections.ExecutionBuilds);
  }

  /**
   * Removes the build identity each of the ended trees rested under (agbossjs/agboss#1661): the caller, the retention
   * sweep, has decided they are over. One transaction, so a sweep's batch goes whole or not at all. The number removed.
   */
  readonly forgetExecutionBuilds = (
    trees: readonly { readonly tenantId: string; readonly rootExecutionId: string }[],
  ): Promise<number> =>
    trees.length === 0
      ? Promise.resolve(0)
      : this.connection.inTransaction(async ({ db, session }) => {
          const removed = await db
            .collection<ExecutionBuildDocument>(Collections.ExecutionBuilds)
            .deleteMany(
              { _id: { $in: trees.map((tree) => idOf(tree.tenantId, tree.rootExecutionId)) } },
              { session },
            );
          return removed.deletedCount;
        });

  readonly stampExecution = (stamp: BuildStamp): Promise<StampOutcome> =>
    this.connection.inTransaction(async ({ db, session }) => {
      const { build } = stamp;
      const executions = db.collection<ExecutionBuildDocument>(Collections.ExecutionBuilds);
      await this.touched(
        db,
        session,
        [shardOf(stamp.tenantId, stamp.rootExecutionId)],
        stamp.application,
      );
      const _id = idOf(stamp.tenantId, stamp.rootExecutionId);
      const status = await this.#lockedStatus(db, session, stamp);
      await executions.updateOne(
        { _id },
        {
          $setOnInsert: {
            tenantId: stamp.tenantId,
            rootExecutionId: stamp.rootExecutionId,
            application: stamp.application,
            startedBuildId: build.buildId,
            startedSnapshotHash: build.snapshotHash,
            startedBuildSequence: build.buildSequence,
            latestBuildId: build.buildId,
            latestSnapshotHash: build.snapshotHash,
            latestBuildSequence: build.buildSequence,
            unattestedReason: stamp.unattestedReason ?? null,
            status,
          },
        },
        { upsert: true, session },
      );
      const moved = await executions.updateOne(
        { _id, latestBuildSequence: { $lte: build.buildSequence } },
        {
          $set: {
            latestBuildId: build.buildId,
            latestSnapshotHash: build.snapshotHash,
            latestBuildSequence: build.buildSequence,
          },
        },
        { session },
      );
      const now = await executions.findOne({ _id }, { session });
      return {
        isStamped: moved.matchedCount > 0,
        latest: now === null ? build : executionBuildOf(now).latest,
      };
    });

  readonly executionBuild = async (
    tenantId: string,
    rootExecutionId: string,
  ): Promise<ExecutionBuild | undefined> => {
    const found = await this.#executions.findOne({ _id: idOf(tenantId, rootExecutionId) });
    return found === null ? undefined : executionBuildOf(found);
  };

  /**
   * The status of the root's record, read after the record is written in this transaction (a stamp and a
   * status write of the record then conflict and one runs again, so the mirror is never stale); `gone` when
   * the root has no record.
   */
  async #lockedStatus(db: Db, session: ClientSession, stamp: BuildStamp): Promise<string> {
    const found = await db
      .collection<{ status?: string }>(Collections.ExecutionRecords)
      .findOneAndUpdate(
        { tenantId: stamp.tenantId, runId: stamp.rootExecutionId },
        { $inc: { buildStamps: 1 } },
        { session, returnDocument: "after", projection: { status: 1 } },
      );
    return found?.status ?? "gone";
  }

  /** The guard documents `shards` of the application written, so a transaction that wrote another of them conflicts. */
  protected async touched(
    db: Db,
    session: ClientSession,
    shards: readonly number[],
    application: string,
  ): Promise<void> {
    for (const shard of shards)
      await db
        .collection<GuardDocument>(Collections.BuildGuards)
        .updateOne(
          { _id: idOf(application, shard) },
          { $inc: { touches: 1 } },
          { upsert: true, session },
        );
  }
}
