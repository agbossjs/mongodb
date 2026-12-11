/** agbossjs/agboss#1469: the rate limits hold counters of a provider or a key, no person: their erasure runs on the store's connection and leaves all. */
import { ErasureKind } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { MongoRateLimitRepository } from "../../src/index.js";
import { instanceConnection } from "../contracts/mongodb-store.js";
import { TestApplicationContext } from "../support/application-context.js";
import { emptyAll, testDatabase } from "../support/database.js";

const database = testDatabase();
beforeEach(() => emptyAll(database.url()));

describe("MongoRateLimitRepository: eraseData", () => {
  it("is the data map's erasure over the store's connection: nothing of it is a person's, nothing is touched", async () => {
    const connection = await instanceConnection(database, "instance-1");
    const limits = new MongoRateLimitRepository(
      connection,
      new VirtualClock(),
      new TestApplicationContext(),
    );

    const erased = await limits.eraseData({
      scope: { kind: ErasureKind.Owner, tenantId: "default", ownerId: "o1" },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });

    expect(erased).toStrictEqual({ erased: {}, tombstoned: {}, cleared: {}, notSelected: [] });
  });
});
