import { RandomIdGenerator } from "@agboss/core";
import { threadPruningContract } from "@agboss/core/testing/contracts";
import { MongoExecutionRecordRepository } from "../../src/index.js";
import { emptyAll, testDatabase } from "../support/database.js";
import { CONTRACT_ROWS } from "./mongodb-sets.js";
import { mongoStore } from "./mongodb-store.js";

/**
 * The active thread's sliding window (agbossjs/agboss#1661, #1689) through the core's `threadPruningContract`: it is not part of
 * `storeConformance`, a store runs it itself. `pruneThreadTurns` with the pause answers and the status history that hang on a
 * pruned record.
 */
const database = testDatabase();

threadPruningContract({
  name: "MongoDB",
  reset: () => emptyAll(database.url(), [CONTRACT_ROWS]),
  ...mongoStore(
    database,
    (connection, seam) =>
      new MongoExecutionRecordRepository(
        connection,
        seam.clock,
        seam.application,
        new RandomIdGenerator(),
      ),
  ),
});
