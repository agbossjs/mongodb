import { dataMapContract } from "@agboss/core/testing/contracts";
import { Collections } from "../../src/connection/collections.js";
import { MONGODB_STORES } from "../../src/index.js";
import { openConnection, testDatabase } from "../support/database.js";

/**
 * The data maps of the MongoDB stores are the truth about their collections (agbossjs/agboss#1470): every collection of the
 * migrated database is declared, every declared collection exists — on an empty database too (the list of collections is
 * the migrations', not the documents'). A document has no catalog of fields, so the fields are proved by the erasure contract
 * on the documents the stores really wrote: its plan case plants a canary in every declared Payload and Identity column, and
 * its "no undeclared collection or column" case fails on any field of a raw document that no data map declares
 * (agbossjs/agboss#1472, decision 150). Pending the Docker stage.
 */
const database = testDatabase();
const NOT_STORES = new Set(["contract_rows", Collections.SchemaVersion]);

dataMapContract({
  name: "MongoDB",
  stores: MONGODB_STORES,
  collections: async () => {
    const connection = await openConnection(database.url());
    try {
      const collections = await connection.db.listCollections({}, { nameOnly: true }).toArray();
      return collections
        .map(({ name }) => name)
        .filter((name) => !name.startsWith("system.") && !NOT_STORES.has(name));
    } finally {
      await connection.onDestroy();
    }
  },
});
