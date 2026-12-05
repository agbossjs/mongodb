/**
 * agbossjs/agboss#1336 on a real MongoDB (pending until the Docker stage): the marks of a tree —
 * cancel, stop, pause, erasure — are fields of its fence document `agboss_tree_fences`, which no lease
 * operation writes, so a root's renewal never meets a fenced write of a child. Fault scenarios: a
 * cancel racing a fenced write, a stop during a child's write, a crash between the mark and the write,
 * and the renewal that no longer conflicts with a child's open transaction. The mark and the fenced
 * write are ordered by the one document both write: the loser waits or is run again, never both win.
 */
import {
  ExecutionError,
  IdempotencyRunStatus,
  InterruptMode,
  StoreClock,
  StoreTimeSource,
  type ExecutionLease,
} from "@agboss/core";
import { effectKeyForTesting } from "@agboss/core/testing/contracts";
import { hours } from "@agboss/core/units";
import { beforeEach, describe, expect, it } from "vitest";
import {
  Collections,
  MongoExecutionLeaseRepository,
  MongoFencedEffectRepository,
} from "../../src/index.js";
import { treeIdOf } from "../../src/stores/keys.js";
import { HandClock } from "../contracts/lease-races.js";
import { instanceConnection } from "../contracts/mongodb-store.js";
import { TestApplicationContext } from "../support/application-context.js";
import { emptyAll, testDatabase } from "../support/database.js";

const database = testDatabase();
const LEASE = hours(1);
const TENANT = "default";
beforeEach(() => emptyAll(database.url()));

const storeClock = (): StoreClock => new StoreClock(StoreTimeSource.Test, new HandClock());

async function instance(instanceId: string, store: StoreClock) {
  const connection = await instanceConnection(database, instanceId);
  return {
    connection,
    leases: new MongoExecutionLeaseRepository(
      connection,
      store,
      new TestApplicationContext(instanceId),
    ),
    effects: new MongoFencedEffectRepository(connection, store),
  };
}

/** The key of one effect `name` under `lease`, of the tree of `root` (a child's key names its root). */
const keyOf = (lease: ExecutionLease, name: string, root = lease.rootExecutionId) =>
  effectKeyForTesting({
    scopeKey: `${TENANT}:${lease.rootExecutionId}`,
    tenantId: TENANT,
    leaseExecutionId: lease.rootExecutionId,
    rootExecutionId: root,
    token: lease.token,
    idempotencyKey: `${lease.rootExecutionId}:charge:${name}`,
    name,
  });

const leased = (lease: ExecutionLease | undefined): ExecutionLease => {
  if (lease === undefined) throw new Error("the take was refused");
  return lease;
};

const tree = (root: string) => ({ tenantId: TENANT, rootExecutionId: root });

const settledWithin = (promise: Promise<unknown>, ms: number): Promise<boolean> =>
  Promise.race([
    promise.then(
      () => true,
      () => true,
    ),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
  ]);

const rejection = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );

/** A write held open inside its transaction until `release()`: `inside` resolves once its work runs. */
function heldOpen() {
  let release = (): void => undefined;
  let enter = (): void => undefined;
  const opened = new Promise<void>((resolve) => (release = resolve));
  const inside = new Promise<void>((resolve) => (enter = resolve));
  return {
    inside,
    release,
    work: async () => {
      enter();
      await opened;
      return { receipt: "r" };
    },
  };
}

describe("the marks are fields of the fence document, which no lease operation writes", () => {
  it("a cancel, a stop and a pause make the fence document and no lease document; the first acquire is token 1", async () => {
    const one = await instance("instance-1", storeClock());
    await one.leases.requestCancel(tree("marked"));
    await one.leases.requestStop(tree("marked"), InterruptMode.AfterStep);
    await one.leases.requestPause(tree("marked"), { mode: InterruptMode.AfterStep });

    const fences = one.connection.db.collection<{ _id: string }>(Collections.TreeFences);
    expect(await fences.findOne({ _id: treeIdOf(TENANT, "marked") })).toMatchObject({
      cancelRequestedAt: expect.any(Date) as Date,
      stopMode: InterruptMode.AfterStep,
      isExternallyPaused: true,
    });
    expect(
      await one.connection.db
        .collection<{ _id: string }>(Collections.ExecutionLeases)
        .countDocuments({ _id: treeIdOf(TENANT, "marked") }),
    ).toBe(0);
    const first = await one.leases.acquire(TENANT, "marked", LEASE);
    expect(first).toMatchObject({ token: 1 });
    expect(first?.takenOverFrom).toBeUndefined();
  });

  it("the root's renewals never conflict with a child's open fenced transaction", async () => {
    const store = storeClock();
    const one = await instance("instance-1", store);
    const root = leased(await one.leases.acquire(TENANT, "root-c", LEASE));
    const child = leased(await one.leases.acquire(TENANT, "child-c", LEASE));
    const open = heldOpen();
    const write = one.effects.runOnce(keyOf(child, "charge", "root-c"), open.work);
    await open.inside;

    // the child's transaction wrote the fence document and its own lease; the root's lease is free
    expect(await settledWithin(one.leases.renew(root, LEASE), 600)).toBe(true);
    open.release();
    expect((await write).status).toBe(IdempotencyRunStatus.Ran);
  });
});

describe("a cancel racing a fenced write", () => {
  it("waits for the open write: it lands first, the next is refused", async () => {
    const store = storeClock();
    const one = await instance("instance-1", store);
    const two = await instance("instance-2", store);
    const lease = leased(await one.leases.acquire(TENANT, "wait", LEASE));
    const open = heldOpen();
    const write = one.effects.runOnce(keyOf(lease, "first"), open.work);
    await open.inside;

    const cancel = two.leases.requestCancel(tree("wait"));
    expect(await settledWithin(cancel, 600)).toBe(false);
    open.release();
    expect((await write).status).toBe(IdempotencyRunStatus.Ran);
    await cancel;

    const later = await rejection(one.effects.runOnce(keyOf(lease, "later"), () => ({ r: 2 })));
    expect(later).toBeInstanceOf(ExecutionError.CancelFenced);
  });

  it("many rounds: a write the cancel did not wait for is refused, one it waited for landed before the mark", async () => {
    const store = storeClock();
    const one = await instance("instance-1", store);
    const two = await instance("instance-2", store);
    for (let round = 0; round < 15; round += 1) {
      const root = `round-${String(round)}`;
      const lease = leased(await one.leases.acquire(TENANT, root, LEASE));
      const [written, cancelled] = await Promise.allSettled([
        one.effects.runOnce(keyOf(lease, "w"), () => ({ r: round })),
        two.leases.requestCancel(tree(root)),
      ]);
      expect(cancelled.status).toBe("fulfilled");
      if (written.status === "rejected")
        expect(written.reason).toBeInstanceOf(ExecutionError.CancelFenced);
      // whatever the order, nothing is written after the cancel answered
      const after = await rejection(one.effects.runOnce(keyOf(lease, "after"), () => ({ r: 0 })));
      expect(after).toBeInstanceOf(ExecutionError.CancelFenced);
    }
  });
});

describe("a stop during a child's write", () => {
  it("an immediate stop waits for the child's open write; the next write of the tree is stop-fenced", async () => {
    const store = storeClock();
    const one = await instance("instance-1", store);
    const two = await instance("instance-2", store);
    const child = leased(await one.leases.acquire(TENANT, "child-st", LEASE));
    const open = heldOpen();
    const write = one.effects.runOnce(keyOf(child, "charge", "root-st"), open.work);
    await open.inside;

    const stop = two.leases.requestStop(tree("root-st"), InterruptMode.Immediate);
    expect(await settledWithin(stop, 600)).toBe(false);
    open.release();
    expect((await write).status).toBe(IdempotencyRunStatus.Ran);
    await stop;

    const later = await rejection(
      one.effects.runOnce(keyOf(child, "later", "root-st"), () => ({ r: 2 })),
    );
    expect(later).toMatchObject({ code: "execution.stopped.fenced" });
  });
});

describe("a crash between the mark and the write", () => {
  it("a write that fails after the mark committed leaves no payload and the mark stays", async () => {
    const store = storeClock();
    const one = await instance("instance-1", store);
    const lease = leased(await one.leases.acquire(TENANT, "crash", LEASE));
    await one.leases.requestCancel(tree("crash"));

    // the write that was about to run when the process died: refused before its work, nothing written
    let ran = false;
    const refused = await rejection(
      one.effects.runOnce(keyOf(lease, "lost"), () => {
        ran = true;
        return { r: 1 };
      }),
    );
    expect(refused).toBeInstanceOf(ExecutionError.CancelFenced);
    expect(ran).toBe(false);
    expect(
      await one.connection.db
        .collection(Collections.FencedEffectResults)
        .countDocuments({ tenantId: TENANT }),
    ).toBe(0);
    // the mark is permanent: a restarted instance reads it
    const restarted = await instance("instance-2", store);
    expect(await restarted.leases.isCancelRequested(tree("crash"))).toBe(true);
  });

  it("a write whose transaction aborts after it wrote the fence document leaves the mark unaffected and no payload", async () => {
    const store = storeClock();
    const one = await instance("instance-1", store);
    const lease = leased(await one.leases.acquire(TENANT, "abort", LEASE));

    const failed = await rejection(
      one.effects.runOnce(keyOf(lease, "boom"), () => {
        throw new Error("the process died");
      }),
    );
    expect(failed).toBeInstanceOf(Error);
    expect(
      await one.connection.db
        .collection(Collections.FencedEffectResults)
        .countDocuments({ tenantId: TENANT }),
    ).toBe(0);
    expect(await one.leases.isCancelRequested(tree("abort"))).toBe(false);
    await one.leases.requestCancel(tree("abort"));
    expect(await one.leases.isCancelRequested(tree("abort"))).toBe(true);
  });
});
