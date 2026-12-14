/**
 * agbossjs/agboss#1604 on a real MongoDB: an erased tree takes no mark. A mark's single command carries `erasedAt: null`
 * in its filter, and an upsert that matched nothing is told apart: an erased document is the refusal
 * (`ExecutionError.Erased`, naming the tree and the writer), a document a concurrent first write inserted is matched by
 * the mark run again. In a transaction the refusal is read first, and a `markErased` landing between that read and the
 * mark's write conflicts with it: the transaction runs again and refuses. Raced from two instances, a late pause never
 * leaves its free-text reason on an erased tree.
 */
import {
  ExecutionError,
  HoldReason,
  InterruptMode,
  StatusTrigger,
  StoreClock,
  StoreTimeSource,
  ThreadStatus,
} from "@agboss/core";
import { seconds } from "@agboss/core/units";
import type { Db } from "mongodb";
import { beforeEach, describe, expect, it } from "vitest";
import { Collections, MongoExecutionLeaseRepository } from "../../src/index.js";
import { treeIdOf } from "../../src/stores/keys.js";
import { markPause, markStop } from "../../src/stores/lease-marks.js";
import { markCancel } from "../../src/stores/cancel-fence.js";
import { upsertedUnlessErased } from "../../src/stores/erased-marks.js";
import { HandClock } from "../contracts/lease-races.js";
import { instanceConnection } from "../contracts/mongodb-store.js";
import { TestApplicationContext } from "../support/application-context.js";
import { emptyAll, testDatabase } from "../support/database.js";

const database = testDatabase();
beforeEach(() => emptyAll(database.url()));

const CLOCK = new StoreClock(StoreTimeSource.Test, new HandClock());
const tree = (root: string) => ({ tenantId: "default", rootExecutionId: root });
const REASON = "Alice Example asked: call +1 555 0100";

async function instance(name: string) {
  const connection = await instanceConnection(database, name);
  const leases = new MongoExecutionLeaseRepository(
    connection,
    CLOCK,
    new TestApplicationContext(name),
  );
  const fences = connection.db.collection<{ _id: string } & Record<string, unknown>>(
    Collections.TreeFences,
  );
  const transitions = connection.db.collection(Collections.ThreadStatusTransitions);
  return { connection, leases, fences, transitions };
}

/** The error `write` rejects with. */
const rejectionOf = (write: Promise<unknown>): Promise<unknown> =>
  write.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );

describe("a mark of an erased tree, outside a transaction", () => {
  it("is refused by the write's own filter — ExecutionError.Erased naming the tree and the writer, nothing written", async () => {
    const { leases, fences } = await instance("instance-1");
    await leases.markErased(tree("t"));
    const erased = await fences.findOne({ _id: treeIdOf("default", "t") });

    const writes: readonly [string, () => Promise<unknown>][] = [
      [
        "requestPause",
        () => leases.requestPause(tree("t"), { mode: InterruptMode.AfterStep, reason: REASON }),
      ],
      ["requestCancel", () => leases.requestCancel(tree("t"))],
      ["requestCancel", () => leases.requestCancel(tree("t"), undefined, { expectedHoldEpoch: 1 })],
      ["requestStop", () => leases.requestStop(tree("t"), InterruptMode.AfterStep)],
      ["unpause", () => leases.unpause(tree("t"))],
      ["latchHoldLift", () => leases.latchHoldLift(tree("t"))],
      ["clearFrameworkHold", () => leases.clearFrameworkHold(tree("t"))],
      ["clearSteer", () => leases.clearSteer(tree("t"), "s-1")],
      [
        "raiseFrameworkHold",
        () => leases.raiseFrameworkHold(tree("t"), { reason: HoldReason.NoCompatibleBuild }),
      ],
    ];
    // the same marks with their history documents: in a transaction, the refusal read first
    const row = {
      tenantId: "default",
      threadId: "thread-1",
      toStatus: ThreadStatus.Running,
      trigger: StatusTrigger.Unpause,
      actor: "alice@example.com",
      reason: REASON,
    };
    const inTransaction: readonly [string, () => Promise<unknown>][] = [
      [
        "requestPause",
        () => leases.requestPause(tree("t"), { mode: InterruptMode.AfterStep }, row),
      ],
      ["requestPause", () => leases.requestPause(tree("t"), { mode: InterruptMode.Immediate })],
      ["requestCancel", () => leases.requestCancel(tree("t"), row)],
      ["requestStop", () => leases.requestStop(tree("t"), InterruptMode.Immediate, row)],
      ["unpause", () => leases.unpause(tree("t"), row)],
      ["clearFrameworkHold", () => leases.clearFrameworkHold(tree("t"), row)],
      [
        "raiseFrameworkHold",
        () => leases.raiseFrameworkHold(tree("t"), { reason: HoldReason.NoCompatibleBuild }, row),
      ],
    ];
    for (const [writer, write] of [...writes, ...inTransaction]) {
      const error = await rejectionOf(write());
      expect(error, writer).toBeInstanceOf(ExecutionError.Erased);
      expect(error, writer).toMatchObject({
        scopeKey: "write",
        tenantId: "default",
        leaseExecutionId: "t",
        rootExecutionId: "t",
        token: 0,
        effect: writer,
      });
      expect(JSON.stringify(error)).not.toContain(REASON);
    }
    expect(await fences.findOne({ _id: treeIdOf("default", "t") })).toEqual(erased);
  });

  it("a mark of a tree that is not erased and not there yet is its first write, also from two instances at once", async () => {
    const one = await instance("instance-1");
    const two = await instance("instance-2");
    for (let round = 0; round < 15; round += 1) {
      const root = tree(`fresh-${String(round)}`);
      await Promise.all([
        one.leases.requestCancel(root),
        two.leases.requestStop(root, InterruptMode.AfterStep),
        one.leases.requestPause(root, { mode: InterruptMode.AfterStep, reason: "look" }),
        two.leases.requestCancel(root),
      ]);
      const marks = await one.leases.markedOf(root);
      expect(marks).toMatchObject({
        isCancelRequested: true,
        stop: { mode: InterruptMode.AfterStep },
        pause: { mode: InterruptMode.AfterStep, reason: "look" },
      });
    }
  });

  it("an unmatched lift, latch, clear or bound cancel of a tree that is not erased is no refusal: nothing to do", async () => {
    const { leases } = await instance("instance-1");
    await leases.requestCancel(tree("other"));

    await expect(leases.unpause(tree("t"))).resolves.toBeUndefined();
    await expect(leases.latchHoldLift(tree("t"))).resolves.toBeUndefined();
    await expect(leases.clearFrameworkHold(tree("t"))).resolves.toBeUndefined();
    await expect(leases.clearSteer(tree("t"), "s-1")).resolves.toBeUndefined();
    await expect(
      leases.requestCancel(tree("t"), undefined, { expectedHoldEpoch: 1 }),
    ).resolves.toBe(false);
  });
});

describe("what tells a refusal from a first write", () => {
  it("an error of the write that is no duplicate key is the write's own: thrown as it is, the write not run again", async () => {
    const { connection } = await instance("instance-1");
    const broken = new Error("the server went away");
    let runs = 0;

    const error = await rejectionOf(
      upsertedUnlessErased({ db: connection.db }, tree("t"), "requestStop", () => {
        runs += 1;
        return Promise.reject(broken);
      }),
    );

    expect(error).toBe(broken);
    expect(runs).toBe(1);
  });

  it("a duplicate key of a document that is not erased runs the write once more", async () => {
    const { connection } = await instance("instance-1");
    let runs = 0;

    const answer = await upsertedUnlessErased(
      { db: connection.db },
      tree("t"),
      "requestStop",
      () => {
        runs += 1;
        return runs === 1
          ? Promise.reject(Object.assign(new Error("E11000"), { code: 11000 }))
          : Promise.resolve("second");
      },
    );

    expect(answer).toBe("second");
    expect(runs).toBe(2);
  });
});

describe("markErased clears the framework's hold", () => {
  it("its reason, build and instants go in the same write as the pause's reason; the epoch and the fence stay; a repeat clears them again", async () => {
    const { leases, fences } = await instance("instance-1");
    const lease = await leases.acquire("default", "h", seconds(30));
    await leases.requestPause(tree("h"), { mode: InterruptMode.AfterStep, reason: REASON });
    await leases.raiseFrameworkHold(tree("h"), {
      reason: HoldReason.NoCompatibleBuild,
      heldByBuildId: "b-1",
    });
    await leases.latchHoldLift(tree("h"));

    await leases.markErased(tree("h"));
    const erased = await fences.findOne({ _id: treeIdOf("default", "h") });
    expect(erased).toMatchObject({ holdEpoch: 1, fencedThroughToken: lease?.token });
    for (const field of [
      "holdReason",
      "holdBuild",
      "heldAt",
      "liftAt",
      "externalPauseReason",
      "pendingSteer",
    ])
      expect(erased, field).not.toHaveProperty(field);

    // a hold written back by hand (a store of another version): a repeat erasure clears it again
    await fences.updateOne(
      { _id: treeIdOf("default", "h") },
      { $set: { holdReason: "no-compatible-build", heldAt: 1 } },
    );
    expect(await leases.markErased(tree("h"))).toBe(false);
    expect(await fences.findOne({ _id: treeIdOf("default", "h") })).toEqual(erased);
  });
});

/**
 * `db` whose first read of the fence collection runs `between` once it answered: another instance's `markErased` lands
 * after the mark's transaction read the document and before it writes.
 */
function interleaved(db: Db, between: () => Promise<unknown>): Db {
  return new Proxy(db, {
    get(target, property, receiver) {
      if (property !== "collection") return Reflect.get(target, property, receiver) as unknown;
      return (name: string) => {
        const collection = target.collection(name);
        if (name !== Collections.TreeFences) return collection;
        return new Proxy(collection, {
          get(inner, key, innerReceiver) {
            if (key !== "findOne") return Reflect.get(inner, key, innerReceiver) as unknown;
            return async (...args: Parameters<typeof inner.findOne>) => {
              const found = await inner.findOne(...args);
              await between();
              return found;
            };
          },
        });
      };
    },
  });
}

describe("a markErased between a mark's read and its write, in the mark's transaction", () => {
  const history = (toStatus: ThreadStatus, trigger: StatusTrigger) => ({
    tenantId: "default",
    threadId: "thread-1",
    toStatus,
    trigger,
    actor: "alice@example.com",
    reason: REASON,
  });
  const marks = [
    [
      "an Immediate pause",
      (scope: { db: Db; session: never }) =>
        markPause(
          scope,
          tree("t"),
          { mode: InterruptMode.Immediate, reason: REASON },
          {
            clock: CLOCK,
            transition: history(ThreadStatus.Pausing, StatusTrigger.Pause),
          },
        ),
    ],
    [
      "a stop",
      (scope: { db: Db; session: never }) =>
        markStop(scope, tree("t"), InterruptMode.Immediate, {
          clock: CLOCK,
          transition: history(ThreadStatus.Stopping, StatusTrigger.Stop),
        }),
    ],
    [
      "a cancel",
      (scope: { db: Db; session: never }) =>
        markCancel(scope, tree("t"), {
          clock: CLOCK,
          transition: history(ThreadStatus.Cancelling, StatusTrigger.Cancel),
        }),
    ],
  ] as const;

  for (const [what, mark] of marks)
    it(`${what}: the mark's write conflicts, its transaction runs again and is refused — no mark, no reason, no history document`, async () => {
      const one = await instance("instance-1");
      const two = await instance("instance-2");
      await one.leases.requestPause(tree("t"), { mode: InterruptMode.AfterStep });
      let attempts = 0;
      let isDone = false;
      const erase = async () => {
        if (isDone) return;
        isDone = true;
        await two.leases.markErased(tree("t"));
      };

      const error = await rejectionOf(
        one.connection.inTransaction(({ db, session }) => {
          attempts += 1;
          return mark({ db: interleaved(db, erase), session: session as never }).then(
            () => undefined,
          );
        }),
      );

      expect(error).toBeInstanceOf(ExecutionError.Erased);
      expect(attempts).toBe(2);
      const fence = await one.fences.findOne({ _id: treeIdOf("default", "t") });
      expect(fence).not.toHaveProperty("externalPauseReason");
      expect(fence).not.toHaveProperty("cancelRequestedAt");
      expect(fence).not.toHaveProperty("stopMode");
      expect(await one.transitions.countDocuments({ reason: REASON })).toBe(0);
    });
});

describe("a late pause and markErased raced on two instances", () => {
  it("never leaves the pause's reason on an erased tree: the pause is refused, or erased with the rest", async () => {
    const one = await instance("instance-1");
    const two = await instance("instance-2");
    for (let round = 0; round < 30; round += 1) {
      const root = tree(`race-${String(round)}`);
      await one.leases.requestCancel(tree(`seed-${String(round)}`));
      const [pause] = await Promise.allSettled([
        one.leases.requestPause(
          root,
          {
            mode: round % 2 === 0 ? InterruptMode.AfterStep : InterruptMode.Immediate,
            reason: REASON,
          },
          round % 3 === 0 ? history() : undefined,
        ),
        two.leases.markErased(root),
      ]);
      if (pause.status === "rejected") {
        expect(pause.reason).toBeInstanceOf(ExecutionError.Erased);
      }
      const fence = await two.fences.findOne({ _id: treeIdOf("default", root.rootExecutionId) });
      expect(fence?.erasedAt).toBeInstanceOf(Date);
      expect(fence).not.toHaveProperty("externalPauseReason");
    }
  });
});

function history() {
  return {
    tenantId: "default",
    threadId: "thread-race",
    toStatus: ThreadStatus.Pausing,
    trigger: StatusTrigger.Pause,
    actor: "alice@example.com",
    reason: REASON,
  };
}
