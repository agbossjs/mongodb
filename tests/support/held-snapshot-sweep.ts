import { VirtualClock } from "@agboss/core/testing";
import { Collections, type MongoConnection, type MongoTransaction } from "../../src/index.js";
import { MongoBuildStore } from "../../src/stores/builds/build-store.js";

/**
 * The seams of the `ensureSnapshot` tests (agbossjs/agboss#1628). On MongoDB nobody waits for a lock: a transaction that writes a
 * document another one holds conflicts, and the driver runs it again. That second run is what is waited for, no timer.
 */

/** A sweep of the snapshots held open: it has read the queues and removed what nothing named, and is not committed. */
export interface HeldSnapshotSweep {
  /** Resolves once another call waits for the sweep (its transaction conflicted and runs again); never when the sweep commits first. */
  readonly blocked: () => Promise<void>;
  /** Commits the sweep; resolves when it has. */
  readonly commit: () => Promise<void>;
}

/** `call`, whose one transaction on `connection` is held open once its work is done, until the commit asked for. */
export async function heldCall(
  connection: MongoConnection,
  call: () => Promise<unknown>,
): Promise<() => Promise<void>> {
  let commit = (): void => undefined;
  const committed = new Promise<void>((resolve) => {
    commit = resolve;
  });
  let entered = (): void => undefined;
  const done = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const real = connection.inTransaction.bind(connection);
  connection.inTransaction = <T>(work: (transaction: MongoTransaction) => Promise<T>) =>
    real(async (transaction) => {
      const result = await work(transaction);
      entered();
      await committed;
      return result;
    });
  const over = call();
  // the call has begun its transaction: the ones after it are not held
  connection.inTransaction = real;
  await Promise.race([
    done,
    over.then(() => {
      throw new Error("the transaction ended before it was held");
    }),
  ]);
  return async () => {
    commit();
    await over;
  };
}

/** Resolves once a transaction that `connection` begins from now on conflicted and runs a second time. */
export function conflictOn(connection: MongoConnection): Promise<void> {
  const real = connection.inTransaction.bind(connection);
  return new Promise((resolve) => {
    connection.inTransaction = <T>(work: (transaction: MongoTransaction) => Promise<T>) => {
      let runs = 0;
      return real((transaction) => {
        runs += 1;
        if (runs === 2) resolve();
        return work(transaction);
      });
    };
  });
}

/**
 * The next transaction on `connection` reads once, which fixes what it sees, and does its work only after `meanwhile`; the
 * function gives how often it ran.
 */
export function begunBefore(
  connection: MongoConnection,
  meanwhile: () => Promise<unknown>,
): () => number {
  const real = connection.inTransaction.bind(connection);
  let runs = 0;
  connection.inTransaction = <T>(work: (transaction: MongoTransaction) => Promise<T>) => {
    connection.inTransaction = real;
    return real(async (transaction) => {
      runs += 1;
      if (runs === 1) {
        const { db, session } = transaction;
        await db.collection(Collections.Snapshots).findOne({}, { session });
        await meanwhile();
      }
      return work(transaction);
    });
  };
  return () => runs;
}

/** The store's own sweep of `application`, held open; the calls beside it are made through `connection` too. */
export async function holdSnapshotSweep(
  connection: MongoConnection,
  application: string,
  since: number,
): Promise<HeldSnapshotSweep> {
  const store = new MongoBuildStore(connection, new VirtualClock());
  const commit = await heldCall(connection, () => store.sweepSnapshots(application, since));
  const conflicted = conflictOn(connection);
  return { blocked: () => conflicted, commit };
}
