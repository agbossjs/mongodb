/** agbossjs/agboss#1469: the cost ledger holds amounts and opaque keys, no person: its erasure runs on its own connection and leaves all. */
import { ErasureKind } from "@agboss/core";
import { beforeEach, describe, expect, it } from "vitest";
import { MongoCostLedgerRepository } from "../../src/index.js";
import { instanceConnection } from "../contracts/mongodb-store.js";
import { emptyAll, testDatabase } from "../support/database.js";

const database = testDatabase();
beforeEach(() => emptyAll(database.url()));

describe("MongoCostLedgerRepository: eraseData", () => {
  it("is the data map's erasure over the store's connection: nothing of it is a person's, nothing is touched", async () => {
    const connection = await instanceConnection(database, "instance-1");

    const erased = await new MongoCostLedgerRepository(connection).eraseData({
      scope: { kind: ErasureKind.Owner, tenantId: "default", ownerId: "o1" },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });

    expect(erased).toStrictEqual({ erased: {}, tombstoned: {}, cleared: {}, notSelected: [] });
  });
});
