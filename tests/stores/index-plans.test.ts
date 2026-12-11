/**
 * agbossjs/mongodb#55 AC2 (agbossjs/agboss#1043) on a real MongoDB (pending until the Docker stage): the commands of the keyset
 * reads, the snapshot sweep and the erasure selects are answered by an index — never a `COLLSCAN`, an in-memory `SORT` or a
 * `skip`. Each command is the one the store sent (captured from the driver's command monitor, never retyped) and is
 * explained as it went (`queryPlanner`). The history search's and the pause scans' plans are in
 * `execution-history-races.test.ts` and `pause-scan-keys.test.ts`.
 */
import { ErasureKind, ExecutionRecordStatus, type ErasureScope } from "@agboss/core";
import type { CommandStartedEvent, Document } from "mongodb";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualClock } from "@agboss/core/testing";
import { MongoExecutionRecordRepository, type MongoConnection } from "../../src/index.js";
import { erasedByMap } from "../../src/stores/erasure/erase-by-map.js";
import * as calls from "../../src/stores/erasure/data-maps-calls.js";
import * as records from "../../src/stores/erasure/data-maps-records.js";
import * as trees from "../../src/stores/erasure/data-maps-trees.js";
import { emptyAll, testDatabase } from "../support/database.js";
import { TestApplicationContext } from "../support/application-context.js";
import { connectionTo, CountingIdGenerator } from "../support/stores.js";

vi.mock("mongodb", async (importOriginal) => {
  const { reportingCommands } = await import("../support/command-log.js");
  return reportingCommands(await importOriginal());
});

const database = testDatabase();
beforeEach(() => emptyAll(database.url()));

/** What a command carries for its session and transaction, never for the plan. */
const SESSION_FIELDS = new Set([
  "lsid",
  "txnNumber",
  "autocommit",
  "startTransaction",
  "readConcern",
  "writeConcern",
  "$clusterTime",
  "$db",
  "$readPreference",
  "maxTimeMS",
]);
const EXPLAINABLE = new Set(["find", "aggregate", "distinct", "update", "delete", "findAndModify"]);

/** The explainable commands `connection` sends from now on, as the driver sent them. */
function sentBy(connection: MongoConnection): Document[] {
  const sent: Document[] = [];
  connection.client.on("commandStarted", (event: CommandStartedEvent) => {
    if (EXPLAINABLE.has(event.commandName)) sent.push(event.command);
  });
  return sent;
}

/** The plan the server runs, as text: the winning plan, never the ones it rejected (a rejected one may sort or scan). */
function winningPlanOf(explain: Document): string {
  const planner =
    (explain as { queryPlanner?: { winningPlan?: unknown } }).queryPlanner ??
    (explain as { stages?: { $cursor?: { queryPlanner?: { winningPlan?: unknown } } }[] })
      .stages?.[0]?.$cursor?.queryPlanner;
  return JSON.stringify(planner?.winningPlan ?? explain);
}

/** The plan of `command` as text; a command that reads or writes by an index only. */
async function expectIndexed(connection: MongoConnection, command: Document): Promise<void> {
  const explainable = Object.fromEntries(
    Object.entries(command).filter(([field]) => !SESSION_FIELDS.has(field)),
  );
  const plan = winningPlanOf(
    await connection.db.command({ explain: explainable, verbosity: "queryPlanner" }),
  );
  const named = `${JSON.stringify(explainable)}\n${plan}`;
  expect("skip" in explainable, named).toBe(false);
  // the command of a collection `_id` alone (a guard document) is an IDHACK, not a scan
  expect(plan, named).not.toContain("COLLSCAN");
  expect(plan, named).not.toContain('"stage":"SORT"');
}

/** A record store over a connection of this test's own, and the commands that connection sends. */
function storeWithLog() {
  const connection = connectionTo(database.url());
  const sent = sentBy(connection);
  const store = new MongoExecutionRecordRepository(
    connection,
    new VirtualClock(),
    new TestApplicationContext(),
    new CountingIdGenerator(),
  );
  return { connection, sent, store };
}

/** Every command in `sent`, explained. */
async function expectAllIndexed(
  connection: MongoConnection,
  sent: readonly Document[],
): Promise<void> {
  expect(sent.length).toBeGreaterThan(0);
  // every command, so a failure names all the missing indexes at once
  const failed: string[] = [];
  for (const command of sent)
    await expectIndexed(connection, command).catch((error: unknown) => {
      failed.push((error as Error).message.split("\n")[0] ?? "");
    });
  expect(failed, "a command is answered by no index").toEqual([]);
}

describe("agbossjs/mongodb#55 AC2: no command of a keyset read, the sweep or an erasure scans a collection", () => {
  it("the page of the records of a status (recovery's keyset), with and without a cursor", async () => {
    const { connection, sent, store } = storeWithLog();

    await store.findByStatus({ status: ExecutionRecordStatus.Running, limit: 10 });
    await store.findByStatus({
      status: ExecutionRecordStatus.Running,
      limit: 10,
      cursor: "some-id",
    });

    await expectAllIndexed(connection, sent);
  });

  it("the snapshot sweep: live builds, stranded roots by keyset, resting counts and the sweep's own reads and delete", async () => {
    const { connection, sent, store } = storeWithLog();
    const { builds } = store;

    await builds.liveBuilds("desk", 0);
    await builds.strandedRoots({
      application: "desk",
      liveSnapshotHashes: ["h1"],
      highestLiveSequence: 1,
      limit: 10,
    });
    await builds.strandedRoots({
      application: "desk",
      liveSnapshotHashes: ["h1"],
      highestLiveSequence: 1,
      limit: 10,
      after: JSON.stringify(["default", "root-1"]),
    });
    await builds.restingCounts("desk");
    await builds.sweepSnapshots("desk", 0);

    await expectAllIndexed(connection, sent);
  });

  it("the erasure of an owner and of a thread: every read, update and delete of every data map is answered by an index", async () => {
    const connection = connectionTo(database.url());
    const sent = sentBy(connection);
    const maps = [...Object.values(calls), ...Object.values(records), ...Object.values(trees)];
    const scopes: ErasureScope[] = [
      { kind: ErasureKind.Owner, tenantId: "acme", ownerId: "ann" },
      { kind: ErasureKind.Thread, tenantId: "acme", threadId: "t1" },
    ];
    for (const scope of scopes)
      for (const map of maps)
        // the trees and threads the scope reaches are named, so every filter has its keys
        await erasedByMap(connection, map, {
          scope,
          keys: () => Promise.resolve({ roots: ["r1"], threads: ["t1"] }),
        });

    await expectAllIndexed(connection, sent);
  });
});
