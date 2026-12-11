/**
 * agbossjs/agboss#1458 on a real MongoDB (pending until the Docker stage): the framework's hold of a tree is
 * its own slot on the fence document beside the operator's pause. A raise sets the reason, the build, the time
 * and the next epoch once; a second raise changes none; an Immediate fence is taken from the root's lease token;
 * the lift's start is latched once; a clear keeps the epoch; the listing is a keyset over the held trees.
 */
import { HoldReason, InterruptMode, StoreClock, StoreTimeSource } from "@agboss/core";
import { minutes } from "@agboss/core/units";
import { beforeEach, describe, expect, it } from "vitest";
import { MongoExecutionLeaseRepository } from "../../src/index.js";
import { HandClock } from "../contracts/lease-races.js";
import { instanceConnection } from "../contracts/mongodb-store.js";
import { TestApplicationContext } from "../support/application-context.js";
import { emptyAll, testDatabase } from "../support/database.js";

const database = testDatabase();
beforeEach(() => emptyAll(database.url()));
const tree = (root: string, tenantId = "default") => ({ tenantId, rootExecutionId: root });

async function leases() {
  const clock = new HandClock();
  const connection = await instanceConnection(database, "instance-1");
  return {
    clock,
    store: new MongoExecutionLeaseRepository(
      connection,
      new StoreClock(StoreTimeSource.Test, clock),
      new TestApplicationContext("instance-1"),
    ),
  };
}

const REQUEST = { reason: HoldReason.NoCompatibleBuild, heldByBuildId: "b1" };

describe("the framework hold", () => {
  it("a raise sets reason, build, time and epoch 1; a second raise changes none of them", async () => {
    const { clock, store } = await leases();
    const first = await store.raiseFrameworkHold(tree("t"), REQUEST);
    await clock.advance(5000);
    const second = await store.raiseFrameworkHold(tree("t"), {
      reason: HoldReason.RequiredInputMissing,
      heldByBuildId: "b2",
    });
    expect(first).toMatchObject({
      reason: HoldReason.NoCompatibleBuild,
      heldByBuildId: "b1",
      liftAt: null,
      holdEpoch: 1,
    });
    expect(second).toEqual(first);
    expect((await store.pauseOf(tree("t"))).hold).toEqual(first);
  });

  it("a hold beside the operator's pause: neither overwrites the other, and a clear leaves the pause", async () => {
    const { store } = await leases();
    await store.requestPause(tree("p"), { mode: InterruptMode.AfterStep, reason: "ops" });
    await store.raiseFrameworkHold(tree("p"), REQUEST);
    const marks = await store.pauseOf(tree("p"));
    expect(marks.pause).toEqual({ reason: "ops", mode: InterruptMode.AfterStep });
    expect(marks.hold?.reason).toBe(HoldReason.NoCompatibleBuild);
    await store.clearFrameworkHold(tree("p"));
    const cleared = await store.pauseOf(tree("p"));
    expect(cleared.hold).toBeUndefined();
    expect(cleared.pause).toEqual({ reason: "ops", mode: InterruptMode.AfterStep });
  });

  it("raises the fence to the root's lease token", async () => {
    const { store } = await leases();
    const lease = await store.acquire("default", "f", minutes(1));
    await store.raiseFrameworkHold(tree("f"), REQUEST);
    expect((await store.pauseOf(tree("f"))).fencedThroughToken).toBe(lease?.token);
  });

  it("the lift's start is latched once; a clear keeps the epoch, so the next raise is epoch 2", async () => {
    const { clock, store } = await leases();
    await store.raiseFrameworkHold(tree("l"), REQUEST);
    const latched = await store.latchHoldLift(tree("l"));
    await clock.advance(9000);
    expect((await store.latchHoldLift(tree("l")))?.liftAt).toBe(latched?.liftAt);
    await store.clearFrameworkHold(tree("l"));
    expect(await store.latchHoldLift(tree("l"))).toBeUndefined();
    expect((await store.raiseFrameworkHold(tree("l"), REQUEST)).holdEpoch).toBe(2);
  });

  it("a page of three names its last tree as the cursor, and a page of none names no cursor", async () => {
    const { store } = await leases();
    for (const root of ["a", "b", "c", "d"]) await store.raiseFrameworkHold(tree(root), REQUEST);
    const page = await store.listFrameworkHolds({ limit: 3 });
    expect(page.items.map((one) => one.rootExecutionId)).toEqual(["a", "b", "c"]);
    const rest = await store.listFrameworkHolds({
      limit: 3,
      ...(page.next === undefined ? {} : { after: page.next }),
    });
    expect(rest.items.map((one) => one.rootExecutionId)).toEqual(["d"]);
    expect(rest.next).toBeUndefined();
    expect(await store.listFrameworkHolds({ limit: 0 })).toEqual({ items: [] });
  });

  it("the listing is a keyset by tenant and root, filtered by reason and build", async () => {
    const { store } = await leases();
    for (const root of ["a", "b", "c"]) await store.raiseFrameworkHold(tree(root), REQUEST);
    await store.raiseFrameworkHold(tree("d"), {
      reason: HoldReason.RestoredValueInvalid,
      heldByBuildId: "b9",
    });
    const first = await store.listFrameworkHolds({ limit: 2 });
    expect(first.items.map((one) => one.rootExecutionId)).toEqual(["a", "b"]);
    const rest = await store.listFrameworkHolds({
      limit: 5,
      ...(first.next === undefined ? {} : { after: first.next }),
    });
    expect(rest.items.map((one) => one.rootExecutionId)).toEqual(["c", "d"]);
    expect(
      (await store.listFrameworkHolds({ limit: 5, reason: HoldReason.RestoredValueInvalid })).items,
    ).toHaveLength(1);
    expect((await store.listFrameworkHolds({ limit: 5, heldByBuildId: "b1" })).items).toHaveLength(
      3,
    );
  });
});
