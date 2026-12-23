import {
  MigrationSafety,
  type SchemaRolloutState,
  type StorageSchemaReport,
} from "@agboss/core/stores";
import type { Db } from "mongodb";
import { z } from "zod";
import { Collections } from "./collections.js";
import { liveLeasesOf } from "./live-leases.js";
import { existingCollectionsOf, collatedCollectionsOf } from "./schema.js";
import {
  BASELINE,
  MIGRATIONS,
  SCHEMA_DOCUMENT_ID,
  SCHEMA_VERSION,
  type MongoMigration,
} from "./schema-version.js";

/**
 * What the database's schema is (agbossjs/agboss#1624, #1617), read and never changed: `agboss db status`, `agboss db check` and the gate
 * of `agboss db migrate` (`--online-only`, `--dry-run`) take it. A version document is raised last by a migration, so a database
 * with collections and no version, or at this version with a collection gone, is half migrated (`incomplete`).
 */

/** How long ago an instance's last beat may be to count as alive: the core's default `livenessTtl` (150 s). */
export const LIVE_INSTANCE_BEAT_MS = 150_000;

const Stored = z.object({ version: z.number().int().min(0), baseline: z.string().optional() });

const stepOf = (migration: MongoMigration): StorageSchemaReport["applied"][number] => ({
  version: migration.version,
  name: migration.name,
  safety: migration.safety,
  minReaderVersion: migration.minReaderVersion,
});

/** The steps a database at `applied` still needs, and whether the previous build survives them all. */
function standingOf(applied: number): {
  readonly rollout: SchemaRolloutState;
  readonly pending: readonly MongoMigration[];
} {
  const pending = MIGRATIONS.filter((migration) => migration.version > applied);
  const isOnline = pending.every((migration) => migration.safety === MigrationSafety.OnlineSafe);
  return { rollout: isOnline ? "online-safe" : "stop-required", pending };
}

/** The rollout of a database whose version document is `stored` (`undefined`: none), given the collections it holds. */
function rolloutOf(
  stored: z.infer<typeof Stored> | undefined,
  existing: ReadonlySet<string>,
): { readonly rollout: SchemaRolloutState; readonly pending: readonly MongoMigration[] } {
  const hasSome = Object.values(Collections).some((name) => existing.has(name));
  if (stored === undefined)
    return { rollout: hasSome ? "incomplete" : "uninitialized", pending: [] };
  if (stored.baseline !== BASELINE) return { rollout: "incompatible", pending: [] };
  if (stored.version > SCHEMA_VERSION) return { rollout: "too-new", pending: [] };
  if (stored.version < SCHEMA_VERSION) return standingOf(stored.version);
  const isWhole = Object.values(Collections).every((name) => existing.has(name));
  return { rollout: isWhole ? "current" : "incomplete", pending: [] };
}

/** The instances whose last beat is within `LIVE_INSTANCE_BEAT_MS` of the server's clock. */
const liveInstancesOf = async (db: Db, existing: ReadonlySet<string>): Promise<number> =>
  existing.has(Collections.BuildInstances)
    ? db.collection(Collections.BuildInstances).countDocuments({
        $expr: { $gte: ["$beatAt", { $subtract: [{ $toLong: "$$NOW" }, LIVE_INSTANCE_BEAT_MS] }] },
      })
    : 0;

/** The stored version document of `db`; a document written before the baseline was named belongs to 0.1.1's. */
async function storedVersionOf(db: Db): Promise<z.infer<typeof Stored> | undefined> {
  const found = await db
    .collection<{ _id: string }>(Collections.SchemaVersion)
    .findOne({ _id: SCHEMA_DOCUMENT_ID });
  if (found === null) return undefined;
  const stored = Stored.parse(found);
  return { ...stored, baseline: stored.baseline ?? "baseline_0_1_1" };
}

/** The report of `db`, read without changing anything. */
export async function inspectedMongoSchema(db: Db): Promise<StorageSchemaReport> {
  const stored = await storedVersionOf(db);
  const existing = await existingCollectionsOf(db);
  const standing = rolloutOf(stored, existing);
  const isCollated = (await collatedCollectionsOf(db)).length > 0;
  const appliedVersion = stored?.version ?? 0;
  return {
    backend: "mongodb",
    target: `mongodb (database ${db.databaseName})`,
    ...(stored === undefined ? {} : { baseline: stored.baseline }),
    appliedVersion,
    expectedVersion: SCHEMA_VERSION,
    applied: MIGRATIONS.filter((migration) => migration.version <= appliedVersion).map(stepOf),
    pending: standing.pending.map(stepOf),
    liveLeases: existing.has(Collections.ExecutionLeases) ? (await liveLeasesOf(db)).count : 0,
    liveInstances: await liveInstancesOf(db, existing),
    rollout: isCollated && standing.rollout === "current" ? "incompatible" : standing.rollout,
  };
}
