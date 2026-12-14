/**
 * agbossjs/agboss#1552 on a real MongoDB: a cancel bound to a hold's epoch is ONE conditional command — the hold, the
 * unlatched lift and the epoch are its filter — so no lift, clear or raise lands between its check and its mark. Bound
 * and unmatched it upserts nothing: no fence document is made for a tree never held, no history document is written;
 * with a transition, the history document lands only with the mark. Raced against a latch and a clear-and-raise on
 * another instance, an answer `true` is always a mark on the document and `false` never one.
 */
import {
  HoldReason,
  StatusTrigger,
  StoreClock,
  StoreTimeSource,
  ThreadStatus,
  type NewStatusTransition,
} from "@agboss/core";
import { beforeEach, describe, expect, it } from "vitest";
import { Collections, MongoExecutionLeaseRepository } from "../../src/index.js";
import { treeIdOf } from "../../src/stores/keys.js";
import { HandClock } from "../contracts/lease-races.js";
import { instanceConnection } from "../contracts/mongodb-store.js";
import { TestApplicationContext } from "../support/application-context.js";
import { emptyAll, testDatabase } from "../support/database.js";

const database = testDatabase();
beforeEach(() => emptyAll(database.url()));

const tree = (root: string) => ({ tenantId: "default", rootExecutionId: root });
const CANCEL: NewStatusTransition = {
  tenantId: "default",
  threadId: "thread-1",
  toStatus: ThreadStatus.Cancelling,
  trigger: StatusTrigger.Cancel,
};
const REQUEST = { reason: HoldReason.NoCompatibleBuild };

async function instance(name: string) {
  const connection = await instanceConnection(database, name);
  const leases = new MongoExecutionLeaseRepository(
    connection,
    new StoreClock(StoreTimeSource.Test, new HandClock()),
    new TestApplicationContext(name),
  );
  return {
    leases,
    fences: connection.db.collection<{ _id: string } & Record<string, unknown>>(
      Collections.TreeFences,
    ),
    transitions: connection.db.collection(Collections.ThreadStatusTransitions),
  };
}

describe("a bound cancel writes only with its mark", () => {
  it("a tree never held: false, no fence document made, no history document", async () => {
    const { leases, fences, transitions } = await instance("instance-1");

    expect(await leases.requestCancel(tree("never"), CANCEL, { expectedHoldEpoch: 1 })).toBe(false);

    expect(await fences.countDocuments()).toBe(0);
    expect(await transitions.countDocuments()).toBe(0);
  });

  it("a held tree at another epoch, or with its lift latched: false, the document as it was, no history document", async () => {
    const { leases, fences, transitions } = await instance("instance-1");
    await leases.raiseFrameworkHold(tree("h"), REQUEST);
    const before = await fences.findOne({ _id: treeIdOf("default", "h") });

    expect(await leases.requestCancel(tree("h"), CANCEL, { expectedHoldEpoch: 2 })).toBe(false);
    expect(await leases.requestCancel(tree("h"), CANCEL, { expectedHoldEpoch: 0 })).toBe(false);
    await leases.latchHoldLift(tree("h"));
    const latched = await fences.findOne({ _id: treeIdOf("default", "h") });
    expect(await leases.requestCancel(tree("h"), CANCEL, { expectedHoldEpoch: 1 })).toBe(false);

    expect(latched).toEqual({ ...before, liftAt: expect.any(Number) });
    expect(await fences.findOne({ _id: treeIdOf("default", "h") })).toEqual(latched);
    expect(await transitions.countDocuments()).toBe(0);
  });

  it("held at the epoch: true, the mark and its history document once; a repeat bound the same is true with none more", async () => {
    const { leases, fences, transitions } = await instance("instance-1");
    await leases.raiseFrameworkHold(tree("h"), REQUEST);

    expect(await leases.requestCancel(tree("h"), CANCEL, { expectedHoldEpoch: 1 })).toBe(true);
    expect(await leases.requestCancel(tree("h"), CANCEL, { expectedHoldEpoch: 1 })).toBe(true);

    expect(
      (await fences.findOne({ _id: treeIdOf("default", "h") }))?.cancelRequestedAt,
    ).toBeInstanceOf(Date);
    expect(await transitions.countDocuments({ trigger: StatusTrigger.Cancel })).toBe(1);
  });

  it("a mark made before stays: a bound cancel of a tree no longer held answers false, the mark kept", async () => {
    const { leases } = await instance("instance-1");
    await leases.raiseFrameworkHold(tree("h"), REQUEST);
    await leases.requestCancel(tree("h"));
    await leases.clearFrameworkHold(tree("h"));

    expect(await leases.requestCancel(tree("h"), undefined, { expectedHoldEpoch: 1 })).toBe(false);
    expect(await leases.isCancelRequested(tree("h"))).toBe(true);
  });
});

describe("a cancel of an erased tree (#1604)", () => {
  it("is refused, bound or not, with or without its history document, naming the tree and requestCancel — nothing written", async () => {
    const { leases, fences, transitions } = await instance("instance-1");
    await leases.raiseFrameworkHold(tree("e"), REQUEST);
    await leases.markErased(tree("e"));
    const erased = await fences.findOne({ _id: treeIdOf("default", "e") });

    for (const cancel of [
      () => leases.requestCancel(tree("e")),
      () => leases.requestCancel(tree("e"), CANCEL),
      () => leases.requestCancel(tree("e"), undefined, { expectedHoldEpoch: 1 }),
      () => leases.requestCancel(tree("e"), CANCEL, { expectedHoldEpoch: 1 }),
    ])
      await expect(cancel()).rejects.toMatchObject({
        scopeKey: "write",
        rootExecutionId: "e",
        effect: "requestCancel",
      });

    expect(await fences.findOne({ _id: treeIdOf("default", "e") })).toEqual(erased);
    expect(await transitions.countDocuments()).toBe(0);
  });
});

describe("a bound cancel raced on two instances", () => {
  it("against a latch of the lift: true exactly when the mark is on the document", async () => {
    const one = await instance("instance-1");
    const two = await instance("instance-2");
    let marked = 0;
    for (let round = 0; round < 30; round += 1) {
      const root = tree(`latch-${String(round)}`);
      const { holdEpoch } = await one.leases.raiseFrameworkHold(root, REQUEST);
      const [answer] = await Promise.all([
        one.leases.requestCancel(root, CANCEL, { expectedHoldEpoch: holdEpoch }),
        two.leases.latchHoldLift(root),
      ]);
      expect(await two.leases.isCancelRequested(root)).toBe(answer);
      marked += Number(answer);
    }
    expect(await one.transitions.countDocuments({ trigger: StatusTrigger.Cancel })).toBe(
      Math.min(marked, 1),
    );
  });

  it("against a clear and a raise at the next epoch: a cancel bound to the old epoch never marks the new hold", async () => {
    const one = await instance("instance-1");
    const two = await instance("instance-2");
    for (let round = 0; round < 30; round += 1) {
      const root = tree(`again-${String(round)}`);
      await one.leases.raiseFrameworkHold(root, REQUEST);
      const [answer] = await Promise.all([
        one.leases.requestCancel(root, undefined, { expectedHoldEpoch: 1 }),
        (async () => {
          await two.leases.clearFrameworkHold(root);
          return two.leases.raiseFrameworkHold(root, REQUEST);
        })(),
      ]);
      const marks = await two.leases.pauseOf(root);
      expect(marks.hold?.holdEpoch).toBe(2);
      expect(await two.leases.isCancelRequested(root)).toBe(answer);
    }
  });
});
