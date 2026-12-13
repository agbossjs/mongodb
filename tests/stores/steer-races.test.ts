/**
 * agbossjs/agboss#1529 races on a real MongoDB, each with its interleaving forced: another instance's write lands
 * between a steer's read of the fence document and its write — a cancel, a stop, a hold, `markErased`, another steer —
 * and the steer's write is a write conflict, so its transaction runs again on a snapshot that holds the other's: a
 * refusal for a mark, the directive cleared for an erasure, never a directive on a tree that took none. Then the claim
 * of one directive by many calls on two instances at once: exactly one is first, every other gets nothing.
 */
import {
  ErasureKind,
  ExecutionError,
  HoldReason,
  InterruptMode,
  StoreClock,
  StoreTimeSource,
  type ExecutionLeaseRepository,
  type SteerRecording,
} from "@agboss/core";
import type { Db } from "mongodb";
import { beforeEach, describe, expect, it } from "vitest";
import { Collections, MongoExecutionLeaseRepository } from "../../src/index.js";
import type { MongoConnection } from "../../src/index.js";
import { recordedSteer } from "../../src/stores/steer.js";
import { HandClock } from "../contracts/lease-races.js";
import { instanceConnection } from "../contracts/mongodb-store.js";
import { TestApplicationContext } from "../support/application-context.js";
import { emptyAll, testDatabase } from "../support/database.js";

const database = testDatabase();
beforeEach(() => emptyAll(database.url()));

const TREE = { tenantId: "default", rootExecutionId: "root-1" };
const CLOCK = new StoreClock(StoreTimeSource.Test, new HandClock());

const recordingOf = (steerId: string): SteerRecording => ({
  steer: { steerId, maskedInstruction: `do ${steerId}`, createdAt: "2026-12-13T10:00:00.000Z" },
  ownerId: "owner-1",
  transition: { tenantId: "default", threadId: "thread-1", actor: "ops", reason: steerId },
});

async function instance(name: string) {
  const connection = await instanceConnection(database, name);
  const leases = new MongoExecutionLeaseRepository(
    connection,
    CLOCK,
    new TestApplicationContext(name),
  );
  return { connection, leases };
}

/**
 * A database whose reads of the fence collection run `between` once each answered: the other instance's write
 * lands after the steer read the document and before the steer writes it.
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

/** `recordSteer` on `connection`, with `between` landing inside its first attempt; how many attempts it made. */
async function steerWith(
  connection: MongoConnection,
  steerId: string,
  between: () => Promise<unknown>,
): Promise<{ readonly attempts: number; readonly outcome: Promise<unknown> }> {
  let attempts = 0;
  let isDone = false;
  // once: the first attempt's read only — the attempt run again after the conflict meets nothing
  const once = async (): Promise<void> => {
    if (isDone) return;
    isDone = true;
    await between();
  };
  const outcome = connection.inTransaction(({ db, session }) => {
    attempts += 1;
    return recordedSteer({ db: interleaved(db, once), session }, TREE, recordingOf(steerId), CLOCK);
  });
  await outcome.catch(() => undefined);
  return { attempts, outcome };
}

describe("a write between a steer's read and its write", () => {
  const marks: readonly [
    string,
    (other: ExecutionLeaseRepository) => Promise<unknown>,
    abstract new (...args: never[]) => Error,
  ][] = [
    ["a cancel", (other) => other.requestCancel(TREE), ExecutionError.AlreadyTerminal],
    [
      "a stop",
      (other) => other.requestStop(TREE, InterruptMode.AfterStep),
      ExecutionError.AlreadyTerminal,
    ],
    [
      "a hold",
      (other) => other.raiseFrameworkHold(TREE, { reason: HoldReason.NoCompatibleBuild }),
      ExecutionError.Held,
    ],
    ["markErased", (other) => other.markErased(TREE), ExecutionError.Erased],
  ];

  for (const [what, write, refusal] of marks)
    it(`${what}: the steer runs again and is refused, nothing of it written`, async () => {
      const one = await instance("instance-1");
      const two = await instance("instance-2");
      await one.leases.recordSteer(TREE, recordingOf("s-0"));
      await one.leases.claimSteer(TREE, "s-0", "call-0");

      const { attempts, outcome } = await steerWith(one.connection, "s-1", () => write(two.leases));

      await expect(outcome).rejects.toBeInstanceOf(refusal);
      expect(attempts).toBe(2);
      expect((await two.leases.pendingSteerOf(TREE))?.steerId).toBe(
        what === "markErased" ? undefined : "s-0",
      );
    });

  it("an erasure's block opened in between is not seen by the steer, and its markErased clears the directive after", async () => {
    const one = await instance("instance-1");
    const two = await instance("instance-2");
    const { outcome } = await steerWith(one.connection, "s-1", () =>
      two.leases.openErasure({
        jobId: "job-1",
        selector: { kind: ErasureKind.Owner, tenantId: "default", ownerId: "owner-1" },
        options: "{}",
      }),
    );
    await outcome;
    // the steer committed with the owner on the document: the erasure's enumeration finds the tree
    const found = await two.leases.treesOfScope(
      { kind: ErasureKind.Owner, tenantId: "default", ownerId: "owner-1" },
      { limit: 10 },
    );
    expect(found.items.map((tree) => tree.rootExecutionId)).toEqual(["root-1"]);
    await two.leases.markErased(TREE);
    expect(await one.leases.pendingSteerOf(TREE)).toBeUndefined();
  });

  it("another steer in between: the first runs again and replaces it, superseding it as unclaimed", async () => {
    const one = await instance("instance-1");
    const two = await instance("instance-2");
    const { attempts, outcome } = await steerWith(one.connection, "s-1", () =>
      two.leases.recordSteer(TREE, recordingOf("s-2")),
    );
    expect(await outcome).toEqual({ superseded: expect.objectContaining({ steerId: "s-2" }) });
    expect(attempts).toBe(2);
    expect((await two.leases.pendingSteerOf(TREE))?.steerId).toBe("s-1");
  });

  it("a claim in between: the steer runs again and supersedes nothing (the claimed one was delivered)", async () => {
    const one = await instance("instance-1");
    const two = await instance("instance-2");
    await one.leases.recordSteer(TREE, recordingOf("s-0"));
    const { outcome } = await steerWith(one.connection, "s-1", () =>
      two.leases.claimSteer(TREE, "s-0", "call-0"),
    );
    expect(await outcome).toEqual({ superseded: undefined });
  });
});

describe("claims of one directive at once", () => {
  it("of twenty calls on two instances, exactly one is first, each other gets nothing; the document names the winner", async () => {
    const one = await instance("instance-1");
    const two = await instance("instance-2");
    for (let round = 0; round < 5; round += 1) {
      const steerId = `s-${String(round)}`;
      await one.leases.recordSteer(TREE, recordingOf(steerId));
      const claims = await Promise.all(
        Array.from({ length: 20 }, (_, at) =>
          (at % 2 === 0 ? one : two).leases.claimSteer(TREE, steerId, `call-${String(at)}`),
        ),
      );
      const won = claims.filter((claim) => claim !== undefined);
      expect(won).toHaveLength(1);
      expect(won[0]?.isFirst).toBe(true);
      expect((await one.leases.pendingSteerOf(TREE))?.claimKey).toBe(won[0]?.steer.claimKey);
    }
  });

  it("a claim racing a clear and a new steer: never a claim of a directive that is gone", async () => {
    const one = await instance("instance-1");
    const two = await instance("instance-2");
    for (let round = 0; round < 10; round += 1) {
      const steerId = `s-${String(round)}`;
      await one.leases.recordSteer(TREE, recordingOf(steerId));
      const [claim, cleared] = await Promise.all([
        one.leases.claimSteer(TREE, steerId, "call"),
        two.leases.clearSteer(TREE, steerId),
      ]);
      // the clear returns the directive as it removed it: claimed by the call exactly when the claim landed first
      expect(cleared?.claimKey).toBe(claim === undefined ? undefined : "call");
      expect(await one.leases.pendingSteerOf(TREE)).toBeUndefined();
    }
  });
});
