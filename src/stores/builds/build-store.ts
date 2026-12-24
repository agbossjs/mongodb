import type {
  BuildDrift,
  BuildRef,
  BuildRegistration,
  BuildStore,
  RegisteredBuild,
} from "@agboss/core";
import type { ClientSession, Db } from "mongodb";
import { randomInt } from "node:crypto";

import { Collections } from "../../connection/collections.js";
import { GUARD_SHARDS } from "./build-executions.js";
import { MongoBuildReads } from "./build-reads.js";
import { DUPLICATE_KEY, hasCode, idOf } from "../keys.js";
import { buildRefOf, type BuildDocument, type SnapshotDocument } from "./build-documents.js";

/** The snapshot of a build that registered before, as `ensureSnapshot` saves it again. */
export type SnapshotRegistration = Pick<
  BuildRegistration,
  "application" | "snapshotHash" | "snapshotFormatVersion" | "payload"
>;

/** How often a rank that two builds drew at once is drawn again before the write gives up. */
const RANK_TRIES = 10;

/**
 * `BuildStore` on MongoDB (agbossjs/agboss#1465, ADR-0043): the snapshots once per hash, the builds
 * with their rank, the instances' liveness and the build each root execution rests under — in the four
 * collections `agboss_snapshots`, `agboss_builds`, `agboss_build_instances` and
 * `agboss_execution_builds`. A rank is drawn as `MAX + 1` inside one transaction and made unique by an
 * index (`by_sequence`): two builds that draw one number at once end in a duplicate key, and the loser
 * draws again. A stamp moves a root's latest build up only, in one command filtered on the rank
 * (`latestBuildSequence <= rank`); a stamp and a snapshot sweep both write the application's guard
 * documents in their transactions, so a sweep never decides on a read that a start has outdated. A registration and
 * `ensureSnapshot` write one of them too: the sixteen are a lock that a sweep takes whole and any other caller in part.
 */
export class MongoBuildStore extends MongoBuildReads implements BuildStore {
  readonly registerBuild = (registration: BuildRegistration): Promise<RegisteredBuild> =>
    this.#drawingRank(async (db, session) => {
      const at = this.clock.now();
      await this.#savedSnapshot(db, session, registration, at);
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

  /**
   * Saves a snapshot a queued row names when it is gone (agbossjs/agboss#1628), moving no rank. Called after that row is committed. A sweep
   * open beside it holds every guard document, so this transaction conflicts and runs again until the sweep has committed, then
   * inserts what the sweep removed; a sweep that this one conflicts with runs again and finds the row. Two calls can meet on one
   * guard of the sixteen and on the snapshot itself: the later conflicts, the driver runs it again after a short wait, and it
   * finds the snapshot there. That is a write conflict and never a duplicate key, also when the other committed first.
   */
  readonly ensureSnapshot = (snapshot: SnapshotRegistration): Promise<void> =>
    this.connection.inTransaction(({ db, session }) =>
      this.#savedSnapshot(db, session, snapshot, this.clock.now()),
    );

  /**
   * The snapshot saved when it is not there, under one guard document whichever: an upsert that finds it writes nothing, so without
   * the guard a sweep that decided before it would remove it unseen.
   */
  async #savedSnapshot(
    db: Db,
    session: ClientSession,
    snapshot: SnapshotRegistration,
    at: Date,
  ): Promise<void> {
    const { application, snapshotHash, snapshotFormatVersion, payload } = snapshot;
    await this.touched(db, session, [randomInt(GUARD_SHARDS)], application);
    await db.collection<SnapshotDocument>(Collections.Snapshots).updateOne(
      { _id: idOf(application, snapshotHash) },
      {
        $setOnInsert: { application, snapshotHash, snapshotFormatVersion, payload, createdAt: at },
      },
      { upsert: true, session },
    );
  }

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

  /** The highest rank of the application's builds; 0 for none. */
  async #topRank(application: string, session: ClientSession): Promise<number> {
    const [top] = await this.builds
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
      const other = await this.builds.findOne(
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
