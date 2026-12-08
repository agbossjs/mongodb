import { dataMapContract } from "@agboss/core/testing/contracts";
import { MONGODB_STORES } from "../../src/index.js";
import { openConnection, testDatabase } from "../support/database.js";

/**
 * The data maps of the MongoDB stores are the truth about their collections (agbossjs/agboss#1470): every collection of the
 * migrated database is declared, every declared collection exists. A document has no catalog of fields, so the columns of a
 * collection are the union of the fields of the documents it holds: the erasure contract's plan case plants a canary in every
 * declared Payload and Identity column and reads the raw documents, which proves the fields the other way. Pending the Docker stage.
 *
 * Every document is read (agbossjs/mongodb#55, #1254 pt2): a cap on the read let a field that only a later document carries
 * go unseen, and the check pass without it.
 */
const database = testDatabase();
const SKIPPED = new Set(["contract_rows"]);

dataMapContract({
  name: "MongoDB",
  stores: MONGODB_STORES,
  schema: async () => {
    const connection = await openConnection(database.url());
    try {
      const collections = await connection.db.listCollections({}, { nameOnly: true }).toArray();
      const schema = new Map<string, readonly string[]>();
      for (const { name } of collections) {
        if (name.startsWith("system.") || SKIPPED.has(name)) continue;
        const documents = await connection.db.collection(name).find().toArray();
        schema.set(name, [...new Set(documents.flatMap((one) => Object.keys(one)))]);
      }
      return schema;
    } finally {
      await connection.onDestroy();
    }
  },
});
