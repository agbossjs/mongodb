import type {
  BuildBeat,
  BuildDrift,
  BuildRef,
  BuildRegistration,
  BuildStamp,
  BuildStore,
  Clock,
  ExecutionBuild,
  ListedBuild,
  LiveBuild,
  RegisteredBuild,
  RestingCount,
  RestingRootPage,
  StampOutcome,
  StoredSnapshot,
  StrandedQuery,
} from "@agboss/core";
import { ExecutionRecordStatus } from "@agboss/core";
import type { ClientSession, Collection, Db } from "mongodb";
import { z } from "zod";
import { Collections } from "../../connection/collections.js";
import type { MongoConnection } from "../../connection/mongodb-connection.js";
import { DUPLICATE_KEY, hasCode, idOf } from "../keys.js";
import {
  buildRefOf,
  executionBuildOf,
  listedBuildOf,
  snapshotOf,
  type BuildDocument,
  type BuildInstanceDocument,
  type ExecutionBuildDocument,
  type SnapshotDocument,
} from "./build-documents.js";

/** How many guard documents a stamp spreads over: a sweep writes all of them, a stamp one. */
export const GUARD_SHARDS = 16;

/** How often a rank that two builds drew at once is drawn again before the write gives up. */
const RANK_TRIES = 10;

/** One guard document: the stamps and the sweep of an application meet on it. */
interface GuardDocument {
  _id: string;
  touches: number;
}

/** The keyset of a stranded page: `[tenantId, rootExecutionId]` of the last root of the page before. */
const Keyset = z.tuple([z.string(), z.string()]);

/** A stable shard of a root: its characters summed, not its hash (no entropy is needed to spread). */
const shardOf = (tenantId: string, rootExecutionId: string): number =>
  [...`${tenantId}\u0000${rootExecutionId}`].reduce((sum, ch) => sum + ch.codePointAt(0)!, 0) %
  GUARD_SHARDS;

/**
 * `BuildStore` on MongoDB (agbossjs/agboss#1465, ADR-0043): the snapshots once per hash, the builds
 * with their rank, the instances' liveness and the build each root execution rests under — in the four
 * collections `agboss_snapshots`, `agboss_builds`, `agboss_build_instances` and
 * `agboss_execution_builds`. A rank is drawn as `MAX + 1` inside one transaction and made unique by an
 * index (`by_sequence`): two builds that draw one number at once end in a duplicate key, and the loser
 * draws again. A stamp moves a root's latest build up only, in one command filtered on the rank
 * (`latestBuildSequence <= rank`); a stamp and a snapshot sweep both write the application's guard
 * documents in their transactions, so a sweep never decides on a read that a start has outdated.
 */
export class MongoBuildStore implements BuildStore {
  constructor(
    private readonly connection: MongoConnection,
    private readonly clock: Pick<Clock, "now">,
  ) {}

  get #db(): Db {
    return this.connection.db;
  }

  get #snapshots(): Collection<SnapshotDocument> {
    return this.#db.collection<SnapshotDocument>(Collections.Snapshots);
  }

  get #builds(): Collection<BuildDocument> {
    return this.#db.collection<BuildDocument>(Collections.Builds);
  }

  get #instances(): Collection<BuildInstanceDocument> {
    return this.#db.collection<BuildInstanceDocument>(Collections.BuildInstances);
  }

  get #executions(): Collection<ExecutionBuildDocument> {
    return this.#db.collection<ExecutionBuildDocument>(Collections.ExecutionBuilds);
  }

  readonly registerBuild = (registration: BuildRegistration): Promise<RegisteredBuild> =>
    this.#drawingRank(async (db, session) => {
      const at = this.clock.now();
      await db.collection<SnapshotDocument>(Collections.Snapshots).updateOne(
        { _id: idOf(registration.application, registration.snapshotHash) },
        {
          $setOnInsert: {
            application: registration.application,
            snapshotHash: registration.snapshotHash,
            snapshotFormatVersion: registration.snapshotFormatVersion,
            payload: registration.payload,
            createdAt: at,
          },
        },
        { upsert: true, session },
      );
      const builds = db.collection<BuildDocument>(Collections.Builds);
      const _id = idOf(registration.application, registration.buildId);
      const known = await builds.findOne({ _id }, { session });
      const drift = await this.#driftOf(registration, session);
      if (known !== null) return { ...buildRefOf(known), isNew: false, drift };
      const buildSequence = (await this.#topRank(registration.application, session)) + 1;
      await builds.insertOne(
        {
          _id,
          application: registration.application,
          buildId: registration.buildId,
          snapshotHash: registration.snapshotHash,
          buildSequence,
          snapshotFormatVersion: registration.snapshotFormatVersion,
          registeredAt: at,
          workflowConfigs: Object.entries(registration.workflowConfigs).map(
            ([workflow, config]) => ({ workflow, ...config }),
          ),
        },
        { session },
      );
      return {
        buildId: registration.buildId,
        snapshotHash: registration.snapshotHash,
        buildSequence,
        isNew: true,
        drift,
      };
    });

  readonly activateBuild = (application: string, buildId: string): Promise<BuildRef | undefined> =>
    this.#drawingRank(async (db, session) => {
      const builds = db.collection<BuildDocument>(Collections.Builds);
      const _id = idOf(application, buildId);
      if ((await builds.findOne({ _id }, { session })) === null) return undefined;
      const buildSequence = (await this.#topRank(application, session)) + 1;
      await builds.updateOne({ _id }, { $set: { buildSequence } }, { session });
      const moved = await builds.findOne({ _id }, { session });
      return moved === null ? undefined : buildRefOf(moved);
    });

  readonly heartbeatBuild = async (beat: BuildBeat): Promise<number> => {
    const own = await this.#builds.findOne({ _id: idOf(beat.application, beat.buildId) });
    if (own === null) throw new Error("a build beats only after it registered");
    await this.#instances.updateOne(
      { _id: idOf(beat.application, beat.instanceId) },
      {
        $set: {
          application: beat.application,
          instanceId: beat.instanceId,
          buildId: beat.buildId,
          snapshotHash: beat.snapshotHash,
          beatAt: beat.at,
        },
      },
      { upsert: true },
    );
    return buildRefOf(own).buildSequence;
  };

  readonly retireInstance = async (application: string, instanceId: string): Promise<void> => {
    await this.#instances.deleteOne({ _id: idOf(application, instanceId) });
  };

  readonly liveBuilds = async (
    application: string,
    since: number,
  ): Promise<readonly LiveBuild[]> => {
    const alive = await this.#instances
      .aggregate([
        { $match: { application, beatAt: { $gte: since } } },
        { $group: { _id: "$buildId", instances: { $sum: 1 } } },
      ])
      .toArray();
    const counts = new Map(
      alive.map((row) => {
        const counted = z.object({ _id: z.string(), instances: z.number() }).parse(row);
        return [counted._id, counted.instances] as const;
      }),
    );
    const found = await this.#builds
      .find({ application, buildId: { $in: [...counts.keys()] } })
      .sort({ buildSequence: 1 })
      .toArray();
    return found.map((one) => {
      const ref = buildRefOf(one);
      return { ...ref, instances: counts.get(ref.buildId) ?? 0 };
    });
  };

  readonly listBuilds = async (application: string): Promise<readonly ListedBuild[]> => {
    const found = await this.#builds.find({ application }).sort({ buildSequence: 1 }).toArray();
    return found.map(listedBuildOf);
  };

  readonly buildSequenceOf = async (
    application: string,
    buildId: string,
  ): Promise<number | undefined> => {
    const found = await this.#builds.findOne({ _id: idOf(application, buildId) });
    return found === null ? undefined : buildRefOf(found).buildSequence;
  };

  readonly findSnapshot = async (
    application: string,
    snapshotHash: string,
  ): Promise<StoredSnapshot | undefined> => {
    const found = await this.#snapshots.findOne({ _id: idOf(application, snapshotHash) });
    return found === null ? undefined : snapshotOf(found);
  };

  readonly listSnapshots = async (application: string): Promise<readonly StoredSnapshot[]> => {
    const found = await this.#snapshots.find({ application }).sort({ snapshotHash: 1 }).toArray();
    return found.map(snapshotOf);
  };

  readonly stampExecution = (stamp: BuildStamp): Promise<StampOutcome> =>
    this.connection.inTransaction(async ({ db, session }) => {
      const { build } = stamp;
      const executions = db.collection<ExecutionBuildDocument>(Collections.ExecutionBuilds);
      await this.#touch(
        db,
        session,
        [shardOf(stamp.tenantId, stamp.rootExecutionId)],
        stamp.application,
      );
      const _id = idOf(stamp.tenantId, stamp.rootExecutionId);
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

  readonly strandedRoots = async (query: StrandedQuery): Promise<RestingRootPage> => {
    const after = query.after === undefined ? undefined : Keyset.safeParse(JSON.parse(query.after));
    const found = await this.#executions
      .aggregate([
        {
          $match: {
            application: query.application,
            $or: [
              { latestSnapshotHash: { $nin: [...query.liveSnapshotHashes] } },
              { latestBuildSequence: { $gt: query.highestLiveSequence } },
            ],
            ...(after?.success === true
              ? {
                  $and: [
                    {
                      $or: [
                        { tenantId: { $gt: after.data[0] } },
                        { tenantId: after.data[0], rootExecutionId: { $gt: after.data[1] } },
                      ],
                    },
                  ],
                }
              : {}),
          },
        },
        { $sort: { tenantId: 1, rootExecutionId: 1 } },
        ...restingStages(["paused"]),
        { $limit: query.limit + 1 },
      ])
      .toArray();
    const rows = found.map((row) => {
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
    });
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
        { $match: { application } },
        ...restingStages(["paused", "running"]),
        {
          $group: {
            _id: { snapshotHash: "$latestSnapshotHash", status: { $first: "$resting.status" } },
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
      await this.#touch(db, session, [...Array(GUARD_SHARDS).keys()], application);
      const hashes: unknown[][] = [
        await db
          .collection<BuildInstanceDocument>(Collections.BuildInstances)
          .distinct("snapshotHash", { application, beatAt: { $gte: since } }, { session }),
        // a build that registered since the cutoff has not beaten yet: its snapshot is the one it is about to run
        await db
          .collection<BuildDocument>(Collections.Builds)
          .distinct(
            "snapshotHash",
            { application, registeredAt: { $gte: new Date(since) } },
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
          { $match: { application } },
          ...restingStages(["paused", "running"]),
          { $group: { _id: "$latestSnapshotHash" } },
        ],
        { session },
      )
      .toArray();
    return found.map((row) => z.object({ _id: z.string() }).parse(row)._id);
  }

  /** The guard documents `shards` of the application written, so a transaction that wrote another of them conflicts. */
  async #touch(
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

  /** The highest rank of the application's builds; 0 for none. */
  async #topRank(application: string, session: ClientSession): Promise<number> {
    const [top] = await this.#builds
      .find({ application }, { session })
      .sort({ buildSequence: -1 })
      .limit(1)
      .toArray();
    return top === undefined ? 0 : buildRefOf(top).buildSequence;
  }

  /** The workflows of a registration whose version another build of the application registered with another config hash. */
  async #driftOf(
    registration: BuildRegistration,
    session: ClientSession,
  ): Promise<readonly BuildDrift[]> {
    const drift: BuildDrift[] = [];
    for (const [workflow, config] of Object.entries(registration.workflowConfigs)) {
      const other = await this.#builds.findOne(
        {
          application: registration.application,
          buildId: { $ne: registration.buildId },
          workflowConfigs: {
            $elemMatch: {
              workflow,
              version: config.version,
              configHash: { $ne: config.configHash },
            },
          },
        },
        { session, projection: { _id: 1 } },
      );
      if (other !== null) drift.push({ workflow, ...config });
    }
    return drift;
  }

  /**
   * `work` in one transaction that draws a rank; two writers that draw the same number end in a duplicate key
   * on the rank's unique index, and the loser draws again (a rank is never used twice).
   */
  async #drawingRank<T>(work: (db: Db, session: ClientSession) => Promise<T>): Promise<T> {
    for (let tries = 1; ; tries += 1) {
      try {
        return await this.connection.inTransaction(({ db, session }) => work(db, session));
      } catch (error) {
        if (!hasCode(error, DUPLICATE_KEY) || tries >= RANK_TRIES) throw error;
      }
    }
  }
}

const ExecutionKey = z.object({
  tenantId: z.string(),
  rootExecutionId: z.string(),
  latestBuildId: z.string(),
  latestSnapshotHash: z.string(),
  latestBuildSequence: z.number().int(),
});

/**
 * The stages that keep an execution whose record (the root's, found by its tenant and run id on the
 * record store's `by_run` index) has one of `statuses`; its status is `resting.status`.
 */
function restingStages(statuses: readonly string[]): Record<string, unknown>[] {
  return [
    {
      $lookup: {
        from: Collections.ExecutionRecords,
        let: { tenant: "$tenantId", root: "$rootExecutionId" },
        pipeline: [
          {
            $match: {
              $expr: { $and: [{ $eq: ["$tenantId", "$$tenant"] }, { $eq: ["$runId", "$$root"] }] },
              status: { $in: [...statuses] },
            },
          },
          { $limit: 1 },
          { $project: { _id: 0, status: 1 } },
        ],
        as: "resting",
      },
    },
    { $match: { resting: { $size: 1 } } },
    { $set: { resting: { $first: "$resting" } } },
  ];
}
