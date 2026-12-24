import { RandomIdGenerator } from "@agboss/core";
import type {
  ErasureContractTarget,
  ErasureWorld,
  RawRow,
  StoreInstanceContext,
} from "@agboss/core/testing/contracts";
import { Binary } from "mongodb";
import {
  MongoA2ADirectMessageRepository,
  MongoA2ATaskRepository,
  MongoCheckpointSaver,
  MongoChildExecutionQueueRepository,
  MongoExecutionHistoryRepository,
  MongoExecutionLeaseRepository,
  MongoExecutionRecordRepository,
  MongoExecutionStreamRepository,
  MongoExecutionTreeRepository,
  MongoFencedEffectRepository,
  MongoMeshRequestRepository,
  MongoOutboundCallRepository,
  MongoPausedExecutionRepository,
  MongoRootExecutionQueueRepository,
  type MongoConnection,
} from "../../src/index.js";
import { holdSnapshotSweep } from "../support/held-snapshot-sweep.js";
import { RecordingLogger } from "../support/recording-logger.js";
import { emptyAll, type TestDatabase } from "../support/database.js";
import { Collections } from "../../src/connection/collections.js";
import { CONTRACT_ROWS } from "./mongodb-sets.js";
import { instanceConnection } from "./mongodb-store.js";

/**
 * The erasure contract's target for MongoDB (agbossjs/agboss#1472): the stores of one instance over one database and a
 * reader of its raw documents — every collection, read from the server and never through the stores, each field as its text
 * (a string as it is, a date as ISO text, bytes as their latin-1 text, anything else as JSON). Pending the Docker stage.
 */

/** The text of one stored value. */
function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Binary) return Buffer.from(value.buffer).toString("latin1");
  return JSON.stringify(value);
}

/**
 * What the world leaves out: the schema version's, and the cost ledger's — its store is no part of the contract's set, and the
 * ledger's mark document is made by the schema setup itself, not by a write the plan makes.
 */
const OUTSIDE_THE_SET: ReadonlySet<string> = new Set([
  ...[CONTRACT_ROWS, Collections.SchemaVersion],
  ...[Collections.CostEntries, Collections.CostCounters, Collections.CostMaxSpend],
]);

/** Every document of every collection of the world's stores, as raw rows. */
async function rawRowsOf(connection: MongoConnection): Promise<readonly RawRow[]> {
  const collections = await connection.db.listCollections({}, { nameOnly: true }).toArray();
  const rows: RawRow[] = [];
  for (const { name } of collections) {
    if (name.startsWith("system.") || OUTSIDE_THE_SET.has(name)) continue;
    for (const document of await connection.db.collection(name).find().toArray())
      rows.push({
        collection: name,
        cells: Object.fromEntries(
          Object.entries(document).map(([field, value]) => [field, textOf(value)]),
        ),
      });
  }
  return rows;
}

async function worldOf(database: TestDatabase, seam: StoreInstanceContext): Promise<ErasureWorld> {
  const connection = await instanceConnection(database, seam.instanceId);
  return {
    stores: {
      leases: new MongoExecutionLeaseRepository(connection, seam.storeClock, seam.application),
      records: new MongoExecutionRecordRepository(
        connection,
        seam.clock,
        seam.application,
        new RandomIdGenerator(),
      ),
      pausedExecutions: new MongoPausedExecutionRepository(connection, seam.clock),
      executionTrees: new MongoExecutionTreeRepository(connection),
      checkpointer: new MongoCheckpointSaver(connection),
      meshRequests: new MongoMeshRequestRepository(connection),
      a2aTasks: new MongoA2ATaskRepository(connection),
      a2aDirectMessages: new MongoA2ADirectMessageRepository(connection),
      executionHistory: new MongoExecutionHistoryRepository(connection),
      childQueue: new MongoChildExecutionQueueRepository(
        connection,
        seam.clock,
        seam.application,
        new RecordingLogger(),
      ),
      executionStreams: new MongoExecutionStreamRepository(
        connection,
        seam.clock,
        new RecordingLogger(),
      ),
      rootQueue: new MongoRootExecutionQueueRepository(
        connection,
        seam.clock,
        seam.application,
        new RecordingLogger(),
      ),
      fencedEffects: new MongoFencedEffectRepository(connection, seam.storeClock),
      outboundCalls: new MongoOutboundCallRepository(connection, seam.storeClock),
    },
    // a sweep held open for the core's case of a root queued beside it (agbossjs/agboss#1628); a pin before that case ignores it
    ...{
      snapshotSweep: {
        hold: (application: string, since: number) =>
          holdSnapshotSweep(connection, application, since),
      },
    },
    rawRows: () => rawRowsOf(connection),
  };
}

/** The erasure target of the file's database. */
export const mongoErasureTarget = (database: TestDatabase): ErasureContractTarget => ({
  name: "MongoDB",
  // the core set names SQLite's collections; the pause notices of MongoDB live in agboss_pause_notices
  unplantable: new Map([
    [
      "agboss_pause_notices.problem",
      "the fixed code of the last failure (never a message): set by a failed delivery of a notice, no text a person wrote can be in it",
    ],
  ]),
  reset: () => emptyAll(database.url(), [CONTRACT_ROWS]),
  world: (seam) => worldOf(database, seam),
});
