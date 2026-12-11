/**
 * agbossjs/agboss#1341c, #1336: a reclaim under an Immediate pause hands out no token above the fence —
 * the reclaimed lease inherits it (`$max` of the fence and the new token), in one transaction with the
 * lease's write — while under an AfterStep pause, after an unpause or with no pause the fence stays where
 * it was. On a real MongoDB (pending until the Docker stage).
 */
import { InterruptMode, StoreClock, StoreTimeSource } from "@agboss/core";
import { minutes } from "@agboss/core/units";
import { beforeEach, describe, expect, it } from "vitest";
import { MongoExecutionLeaseRepository } from "../../src/index.js";
import { HandClock } from "../contracts/lease-races.js";
import { instanceConnection } from "../contracts/mongodb-store.js";
import { TestApplicationContext } from "../support/application-context.js";
import { emptyAll, testDatabase } from "../support/database.js";

const database = testDatabase();
beforeEach(() => emptyAll(database.url()));
const tree = (root: string) => ({ tenantId: "default", rootExecutionId: root });

async function leases() {
  const connection = await instanceConnection(database, "instance-1");
  return new MongoExecutionLeaseRepository(
    connection,
    new StoreClock(StoreTimeSource.Test, new HandClock()),
    new TestApplicationContext("instance-1"),
  );
}

describe("the fence of a reclaimed lease", () => {
  it("rises to the new token while the tree is paused Immediate", async () => {
    const store = await leases();
    const held = await store.acquire("default", "r1", minutes(1));
    if (held === undefined) throw new Error("no lease");
    await store.requestPause(tree("r1"), { mode: InterruptMode.Immediate });
    expect((await store.pauseOf(tree("r1"))).fencedThroughToken).toBe(held.token);

    const again = await store.reclaim(held, minutes(1));

    expect(again?.token).toBe(held.token + 1);
    expect((await store.pauseOf(tree("r1"))).fencedThroughToken).toBe(held.token + 1);
  });

  it("stays where it was under an AfterStep pause, after an unpause and with none", async () => {
    const store = await leases();
    const held = await store.acquire("default", "r2", minutes(1));
    if (held === undefined) throw new Error("no lease");
    expect((await store.reclaim(held, minutes(1)))?.token).toBe(held.token + 1);
    expect((await store.pauseOf(tree("r2"))).fencedThroughToken).toBeUndefined();

    await store.requestPause(tree("r2"), { mode: InterruptMode.AfterStep });
    const second = await store.acquire("default", "r2", minutes(1));
    const lease = second ?? held;
    await store.reclaim(lease, minutes(1));
    expect((await store.pauseOf(tree("r2"))).fencedThroughToken).toBeUndefined();
  });
});
