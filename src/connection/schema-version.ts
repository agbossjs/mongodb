import { MigrationSafety } from "@agboss/core/stores";
import type { Db } from "mongodb";
import { z } from "zod";
import { MongoSchemaMissingError, MongoSchemaTooNewError } from "../errors.js";
import { MongoSchemaIncompatibleError } from "../schema-errors.js";
import { Collections } from "./collections.js";
import {
  DEFAULT_LEASE_WAIT,
  refuseLiveLeases,
  waitForLeasesToLapse,
  type LeaseWait,
  type Sleep,
} from "./live-leases.js";
import { ensureSchema, existingCollectionsOf, requireSimpleCollation } from "./schema.js";

/**
 * The schema's version (agbossjs/agboss#891): one document of `agboss_schema`,
 * `{ _id: "agboss", version }`. A migration makes the collections and indexes first and raises the
 * version last (`$max`: of concurrent runs none lowers it), so a version there means its schema
 * is. A start checks it (`SchemaSetup.Check`, the default) — none, an older one or a collection
 * gone is `MongoSchemaMissingError`, a newer one `MongoSchemaTooNewError` — and never creates
 * anything: the application's pods need no rights to change the schema.
 */

/** One migration of this package: what a version adds. */
export interface MongoMigration {
  readonly version: number;
  readonly name: string;
  /** Whether the previous build (N-1) goes on reading and writing while the step is applied (agbossjs/agboss#1617, ADR-0044): an annotation missing is `StopRequired`. */
  readonly safety: MigrationSafety;
  /** The least schema version an N-1 build must expect to coexist while the step is applied. */
  readonly minReaderVersion: number;
}

/** The name of the baseline this package ships: the version document of a database it made names it. */
export const BASELINE = "baseline_0_1_2";

/**
 * The package's migrations, in order. Version 1 is the 0.1.2 baseline (agbossjs/agboss#1453, decision
 * 24: a clean slate): every collection and index of the 0.1.2 schema, with no migration from the
 * 0.1.1 database — which holds the baseline `baseline_0_1_1` and is refused with
 * `MongoSchemaIncompatibleError` before anything is read or written. From 0.1.2 on, each store train
 * that changes the schema adds the next version, numbered when the train is cut; none is reserved
 * ahead.
 */
export const MIGRATIONS: readonly MongoMigration[] = [
  // the baseline makes every collection: a database that has none is new, and no old build reads it
  { version: 1, name: BASELINE, safety: MigrationSafety.StopRequired, minReaderVersion: 1 },
  // 0.1.3 (agbossjs/agboss#1520): the index `by_pause_id` of `agboss_pauses`, a listing's pause id
  // an index build is additive: the 0.1.2 build neither reads nor needs it (expand)
  {
    version: 2,
    name: "pauses_by_pause_id",
    safety: MigrationSafety.OnlineSafe,
    minReaderVersion: 1,
  },
  // 0.1.4 (agbossjs/agboss#1614): the durable root queue's collection and indexes, new. The previous build is not correct
  // beside it: its erasure does not reach the collection, its snapshot sweep does not see the queued roots
  {
    version: 3,
    name: "root_execution_queue",
    safety: MigrationSafety.StopRequired,
    minReaderVersion: 3,
  },
  // 0.1.4 (agbossjs/agboss#1613): the execution streams' two collections and their indexes, new. The previous build is not
  // correct beside them: its erasure does not reach them
  {
    version: 4,
    name: "execution_streams",
    safety: MigrationSafety.StopRequired,
    minReaderVersion: 4,
  },
];

/** The baseline a database made before the version document named its baseline holds: 0.1.1's. */
const LEGACY_BASELINE = "baseline_0_1_1";

/** The schema version this package needs: its newest migration's. */
export const SCHEMA_VERSION = MIGRATIONS.reduce(
  (newest, migration) => Math.max(newest, migration.version),
  0,
);

/**
 * Whether bringing a database at `from` to this package applies a step the previous build does not survive (not
 * `OnlineSafe`): only then are the live leases looked at — an online-safe step never waits for what is live, the previous
 * build is meant to go on. A database never migrated (no version) has none: no old instance runs on it.
 */
export function isStopping(
  from: number | undefined,
  migrations: readonly MongoMigration[] = MIGRATIONS,
): boolean {
  return (
    from !== undefined &&
    migrations.some((step) => step.version > from && step.safety !== MigrationSafety.OnlineSafe)
  );
}

/** The `_id` of the version document. */
export const SCHEMA_DOCUMENT_ID = "agboss";

interface SchemaDocument {
  _id: string;
  version: number;
  /** The name of the first migration (the baseline) the database was made from. */
  baseline?: string;
  migratedAt?: Date;
}

const Version = z.object({
  version: z.number().int().min(0),
  baseline: z.string().optional(),
});

const versionsOf = (db: Db) => db.collection<SchemaDocument>(Collections.SchemaVersion);

/** The database's schema version; `undefined` when it was never migrated. */
export async function appliedVersionOf(db: Db): Promise<number | undefined> {
  const found = await versionsOf(db).findOne({ _id: SCHEMA_DOCUMENT_ID });
  return found === null ? undefined : Version.parse(found).version;
}

/**
 * `MongoSchemaIncompatibleError` when the database was made from another baseline than this package's
 * (a 0.1.1 database: its version document names none, or `baseline_0_1_1`): version 1 of 0.1.1 is no
 * version 1 of this package, and nothing migrates it. A database never migrated passes.
 */
export async function assertSameBaseline(db: Db): Promise<void> {
  const found = await versionsOf(db).findOne({ _id: SCHEMA_DOCUMENT_ID });
  if (found === null) return;
  const { baseline = LEGACY_BASELINE } = Version.parse(found);
  if (baseline !== BASELINE)
    throw new MongoSchemaIncompatibleError({ found: baseline, expected: BASELINE });
}

/** `MongoSchemaTooNewError` when `applied` is newer than this package's version. */
function refuseNewer(applied: number | undefined): void {
  const known = applied ?? 0;
  if (known > SCHEMA_VERSION)
    throw new MongoSchemaTooNewError({ applied: known, expected: SCHEMA_VERSION });
}

/**
 * A start's check: the collation of the stores' collections, then the version — this package's
 * one, and every collection of it there. Creates nothing.
 */
export async function checkSchema(db: Db): Promise<void> {
  await requireSimpleCollation(db);
  await assertSameBaseline(db);
  const applied = await appliedVersionOf(db);
  refuseNewer(applied);
  if (applied === undefined || applied < SCHEMA_VERSION)
    throw new MongoSchemaMissingError({ applied, expected: SCHEMA_VERSION });
  const existing = await existingCollectionsOf(db);
  const missing = Object.values(Collections).filter((name) => !existing.has(name));
  if (missing.length > 0)
    throw new MongoSchemaMissingError({ applied, expected: SCHEMA_VERSION, collections: missing });
}

/** What one migration run found and did. */
export interface SchemaMigration {
  /** The version the database was at; `undefined`: never migrated. */
  readonly from: number | undefined;
  /** The migrations this run applied, in order (none when the database was current). */
  readonly applied: readonly MongoMigration[];
}

/** E11000: two runs' upserts of the version document at once — the other one's is there. */
const isDuplicateKey = (error: unknown): boolean =>
  z.object({ code: z.literal(11000) }).safeParse(error).success;

/** Raises the version to this package's, never lowers it. */
async function raiseVersion(db: Db): Promise<void> {
  const raise = () =>
    versionsOf(db).updateOne(
      { _id: SCHEMA_DOCUMENT_ID },
      {
        $max: { version: SCHEMA_VERSION },
        $set: { baseline: BASELINE },
        // Stryker disable next-line BooleanLiteral: equivalent, the server reads only that the operand is a boolean (`false` still stamps the date, server's current_date_node), which migratedAt's test asserts for `true`
        $currentDate: { migratedAt: true },
      },
      { upsert: true },
    );
  try {
    await raise();
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
    await raise();
  }
}

/** What a migration run may be told. */
export interface MigrateSchemaOptions {
  /** Stops the run before it changes anything and before the version is written. */
  readonly signal?: AbortSignal;
  /** Migrates although an execution lease is live (agbossjs/agboss#1104): the caller knows no old instance runs. */
  readonly allowLiveLeases?: boolean;
}

/**
 * Migrates the database to this package's schema: refuses a newer one, refuses an older one with a
 * pending step that is not online-safe while an execution lease is live on the server's clock
 * (`MongoLiveLeasesError`, #1104: stop every old instance first; `allowLiveLeases` overrides; a
 * database at this version is a no-op whatever is live, and one never migrated has no instance to stop), makes every collection and
 * index missing (idempotent — a collection dropped by hand is made again, the ledger's mark
 * failing closed as agbossjs/agboss#832 says), then raises the version. `signal` stops the run
 * before it changes anything and before the version is written.
 */
export async function migrateSchema(
  db: Db,
  options: MigrateSchemaOptions = {},
): Promise<SchemaMigration> {
  const { signal } = options;
  signal?.throwIfAborted();
  await assertSameBaseline(db);
  const from = await appliedVersionOf(db);
  refuseNewer(from);
  if (isStopping(from) && options.allowLiveLeases !== true) await refuseLiveLeases(db);
  await ensureSchema(db);
  signal?.throwIfAborted();
  await raiseVersion(db);
  const applied = MIGRATIONS.filter((migration) => migration.version > (from ?? 0));
  return { from, applied };
}

/** What a start that migrates may be told. */
export interface MigrateAtStartOptions {
  /** Migrates over live leases (the settings' `allowLiveLeases`, agbossjs/agboss#1104). */
  readonly allowLiveLeases?: boolean | undefined;
  /** How long to wait for leases to lapse (a test's bound; default `DEFAULT_LEASE_WAIT`). */
  readonly leaseWait?: LeaseWait | undefined;
  /** What paces the polls (the connection's `Clock`; none: the start cannot wait and refuses at once). */
  readonly sleep?: Sleep | undefined;
}

/**
 * A start with `SchemaSetup.MigrateOnStart` is held to the rule of `migrate` (agbossjs/agboss#1104,
 * ADR-0034: no rolling upgrade across a step that is not online-safe): with one pending on an already
 * migrated database it waits for the live leases to lapse (`waitForLeasesToLapse`: a stopped single
 * instance's own do) and fails with `MongoLiveLeasesError` while one is live; the migration looks
 * once more, so a lease taken meanwhile refuses it too. A database at this version, one never
 * migrated and a newer one are not looked at; `allowLiveLeases` skips the wait and the look.
 */
export async function migrateAtStart(
  db: Db,
  options: MigrateAtStartOptions = {},
): Promise<SchemaMigration> {
  const allowLiveLeases = options.allowLiveLeases === true;
  // another release's database is refused before any lease is looked at or waited for
  await assertSameBaseline(db);
  const from = await appliedVersionOf(db);
  // kept so a newer schema is refused before the lease look; `migrateSchema` refuses it too, and a
  // newer schema waits for nothing, so its removal is equivalent
  // Stryker disable next-line CallExpression: equivalent, see above
  refuseNewer(from);
  if (isStopping(from) && !allowLiveLeases)
    await waitForLeasesToLapse(db, options.leaseWait ?? DEFAULT_LEASE_WAIT, options.sleep);
  return migrateSchema(db, { allowLiveLeases });
}
