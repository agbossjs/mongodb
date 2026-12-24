import type {
  BuildStore,
  RestingCount,
  RestingRoot,
  RestingRootPage,
  StrandedQuery,
} from "@agboss/core";
import { ExecutionRecordStatus } from "@agboss/core";
import type { ClientSession, Collection, Db, Document } from "mongodb";
import { z } from "zod";
import { Collections } from "../../connection/collections.js";
import type { ExecutionBuildDocument } from "./build-documents.js";
import type { BuildInstanceDocument, BuildDocument, SnapshotDocument } from "./build-documents.js";
import { GUARD_SHARDS, MongoBuildExecutions } from "./build-executions.js";

/** The keyset of a stranded page: `[tenantId, rootExecutionId]` of the last root of the page before. */
const Keyset = z.tuple([z.string(), z.string()]);

const ExecutionKey = z.object({
  tenantId: z.string(),
  rootExecutionId: z.string(),
  latestBuildId: z.string(),
  latestSnapshotHash: z.string(),
  latestBuildSequence: z.number().int(),
});

/**
 * The resting executions and the snapshot sweep of the build store (agbossjs/agboss#1465): which roots a build may
 * not be able to continue, how many rest where — both read from the status mirrored into the execution's build
 * document, by one index —, and the sweep that removes the snapshots nothing names. The base of `MongoBuildStore`.
 */
export abstract class MongoBuildResting
  extends MongoBuildExecutions
  implements Pick<BuildStore, "strandedRoots" | "restingCounts" | "sweepSnapshots">
{
  get #executions(): Collection<ExecutionBuildDocument> {
    return this.connection.db.collection<ExecutionBuildDocument>(Collections.ExecutionBuilds);
  }

  readonly strandedRoots = async (query: StrandedQuery): Promise<RestingRootPage> => {
    const found = await this.#executions
      .aggregate([
        {
          $match: {
            application: query.application,
            status: "paused",
            $or: [
              { latestSnapshotHash: { $nin: [...query.liveSnapshotHashes] } },
              { latestBuildSequence: { $gt: query.highestLiveSequence } },
            ],
            ...pastKeyset(query.after),
          },
        },
        { $sort: { tenantId: 1, rootExecutionId: 1 } },
        { $limit: query.limit + 1 },
      ])
      .toArray();
    const rows = found.map(restingRootOf);
    const items = rows.slice(0, query.limit);
    const last = items.at(-1);
    return {
      items,
      ...(rows.length > query.limit && last !== undefined
        ? { next: JSON.stringify([last.tenantId, last.rootExecutionId]) }
        : {}),
    };
  };

  readonly restingCounts = async (application: string): Promise<readonly RestingCount[]> => {
    const found = await this.#executions
      .aggregate([
        { $match: { application, status: { $in: ["paused", "running"] } } },
        {
          $group: {
            _id: { snapshotHash: "$latestSnapshotHash", status: "$status" },
            count: { $sum: 1 },
          },
        },
        { $sort: { "_id.snapshotHash": 1, "_id.status": 1 } },
      ])
      .toArray();
    return found.map((row): RestingCount => {
      const counted = z
        .object({
          _id: z.object({ snapshotHash: z.string(), status: z.enum(["paused", "running"]) }),
          count: z.number(),
        })
        .parse(row);
      return { ...counted._id, count: counted.count };
    });
  };

  readonly sweepSnapshots = (application: string, since: number): Promise<number> =>
    this.connection.inTransaction(async ({ db, session }) => {
      // every shard written: a stamp in flight on any of them conflicts with this sweep and is read after it
      await this.touched(db, session, [...Array(GUARD_SHARDS).keys()], application);
      const hashes: unknown[][] = [
        await db
          .collection<BuildInstanceDocument>(Collections.BuildInstances)
          .distinct("snapshotHash", { application, beatAt: { $gte: since } }, { session }),
        // a build that registered since the cutoff has not beaten yet: its snapshot is the one it is about to run
        await db
          .collection<BuildDocument>(Collections.Builds)
          .distinct(
            "snapshotHash",
            { application, registeredAt: { $gt: new Date(since) } },
            { session },
          ),
        await this.#restingHashes(db, session, application),
        // the children queued or running name the snapshot they were launched under
        await db
          .collection(Collections.ChildExecutionQueue)
          .distinct(
            "snapshotHash",
            { status: { $in: [ExecutionRecordStatus.Queued, ExecutionRecordStatus.Running] } },
            { session },
          ),
        // and so do the roots of the durable queue: a build proves itself fit for a waiting root by that snapshot
        await db
          .collection(Collections.RootExecutionQueue)
          .distinct(
            "snapshotHash",
            { status: { $in: [ExecutionRecordStatus.Queued, ExecutionRecordStatus.Running] } },
            { session },
          ),
      ];
      const named = new Set(
        hashes.flat().filter((hash): hash is string => typeof hash === "string"),
      );
      const removed = await db
        .collection<SnapshotDocument>(Collections.Snapshots)
        .deleteMany({ application, snapshotHash: { $nin: [...named] } }, { session });
      return removed.deletedCount;
    });

  /** The latest snapshots of the application's executions that rest or run. */
  async #restingHashes(db: Db, session: ClientSession, application: string): Promise<string[]> {
    const found = await db
      .collection<ExecutionBuildDocument>(Collections.ExecutionBuilds)
      .aggregate(
        [
          { $match: { application, status: { $in: ["paused", "running"] } } },
          { $group: { _id: "$latestSnapshotHash" } },
        ],
        { session },
      )
      .toArray();
    return found.map((row) => z.object({ _id: z.string() }).parse(row)._id);
  }
}

/** What lies past the keyset a page before ended at (`["tenantId", "rootExecutionId"]` as text); nothing for none. */
function pastKeyset(after: string | undefined): Document {
  const keyset = after === undefined ? undefined : Keyset.safeParse(JSON.parse(after));
  if (keyset?.success !== true) return {};
  const [tenantId, rootExecutionId] = keyset.data;
  return {
    $and: [
      {
        $or: [
          { tenantId: { $gt: tenantId } },
          { tenantId, rootExecutionId: { $gt: rootExecutionId } },
        ],
      },
    ],
  };
}

/** A resting root as a row of the stranded scan has it. */
function restingRootOf(row: unknown): RestingRoot {
  const execution = ExecutionKey.parse(row);
  return {
    tenantId: execution.tenantId,
    rootExecutionId: execution.rootExecutionId,
    latest: {
      buildId: execution.latestBuildId,
      snapshotHash: execution.latestSnapshotHash,
      buildSequence: execution.latestBuildSequence,
    },
  };
}
