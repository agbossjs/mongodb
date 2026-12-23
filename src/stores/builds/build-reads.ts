import type { BuildBeat, ListedBuild, LiveBuild, StoredSnapshot } from "@agboss/core";
import type { Collection, Db } from "mongodb";
import { z } from "zod";
import { Collections } from "../../connection/collections.js";
import { idOf } from "../keys.js";
import {
  buildRefOf,
  listedBuildOf,
  snapshotOf,
  type BuildDocument,
  type BuildInstanceDocument,
  type SnapshotDocument,
} from "./build-documents.js";
import { MongoBuildResting } from "./build-resting.js";

/**
 * The reads and the liveness of the build store (agbossjs/agboss#1465): the instances' beats, the builds alive and
 * registered, the ranks and the snapshots as they are kept. The base of `MongoBuildStore`.
 */
export abstract class MongoBuildReads extends MongoBuildResting {
  get #db(): Db {
    return this.connection.db;
  }

  protected get snapshots(): Collection<SnapshotDocument> {
    return this.#db.collection<SnapshotDocument>(Collections.Snapshots);
  }

  protected get builds(): Collection<BuildDocument> {
    return this.#db.collection<BuildDocument>(Collections.Builds);
  }

  get #instances(): Collection<BuildInstanceDocument> {
    return this.#db.collection<BuildInstanceDocument>(Collections.BuildInstances);
  }

  readonly heartbeatBuild = async (beat: BuildBeat): Promise<number> => {
    const own = await this.builds.findOne({ _id: idOf(beat.application, beat.buildId) });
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
          // an `Api` instance keeps its build's snapshot alive but is no worker (#1614); a beat that says nothing is a worker's
          isWorker: beat.isWorker !== false,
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
        // a document written before `isWorker` existed has none: a worker's
        { $match: { application, beatAt: { $gte: since }, isWorker: { $ne: false } } },
        { $group: { _id: "$buildId", instances: { $sum: 1 } } },
      ])
      .toArray();
    const counts = new Map(
      alive.map((row) => {
        const counted = z.object({ _id: z.string(), instances: z.number() }).parse(row);
        return [counted._id, counted.instances] as const;
      }),
    );
    const found = await this.builds
      .find({ application, buildId: { $in: [...counts.keys()] } })
      .sort({ buildSequence: 1 })
      .toArray();
    return found.map((one) => {
      const ref = buildRefOf(one);
      return { ...ref, instances: counts.get(ref.buildId) ?? 0 };
    });
  };

  readonly listBuilds = async (application: string): Promise<readonly ListedBuild[]> => {
    const found = await this.builds.find({ application }).sort({ buildSequence: 1 }).toArray();
    return found.map(listedBuildOf);
  };

  readonly buildSequenceOf = async (
    application: string,
    buildId: string,
  ): Promise<number | undefined> => {
    const found = await this.builds.findOne({ _id: idOf(application, buildId) });
    return found === null ? undefined : buildRefOf(found).buildSequence;
  };

  readonly findSnapshot = async (
    application: string,
    snapshotHash: string,
  ): Promise<StoredSnapshot | undefined> => {
    const found = await this.snapshots.findOne({ _id: idOf(application, snapshotHash) });
    return found === null ? undefined : snapshotOf(found);
  };

  readonly listSnapshots = async (application: string): Promise<readonly StoredSnapshot[]> => {
    const found = await this.snapshots.find({ application }).sort({ snapshotHash: 1 }).toArray();
    return found.map(snapshotOf);
  };
}
