import {
  ErasureKind,
  StoreClock,
  StoreTimeSource,
  type ErasureTarget,
  type OutboundCallRecord,
} from "@agboss/core";
import { effectKeyForTesting } from "@agboss/core/testing/contracts";
import type { EffectKey, OutboundCallIntent, OutboundCallState } from "@agboss/core/stores";
import { VirtualClock } from "@agboss/core/testing";
import { hours } from "@agboss/core/units";
import {
  Collections,
  type MongoConnection,
  MongoExecutionLeaseRepository,
  MongoFencedEffectRepository,
  MongoOutboundCallRepository,
} from "../../src/index.js";
import { TestApplicationContext } from "../support/application-context.js";
import type { TestDatabase } from "../support/database.js";
import { instanceConnection } from "../contracts/mongodb-store.js";

/**
 * Two instances in the rollout of a new `idempotencySecret` (agbossjs/agboss#1628): each makes the digest of a business
 * key under its current secret and under the previous one, so the two hold the same pair the other way round.
 */

/** Which secret an instance writes under, and which other one it knows. */
export enum Step {
  Before = "writes under the old secret, knows no other",
  Prepared = "writes under the old secret, knows the new one",
  Rotated = "writes under the new secret, knows the old one",
  After = "writes under the new secret, knows no other",
}

/** The two steps that write under different secrets, in both orders: whichever comes first, the other finds its work. */
export const ORDERS: readonly (readonly [Step, Step])[] = [
  [Step.Prepared, Step.Rotated],
  [Step.Rotated, Step.Prepared],
];

/** Every two steps that run side by side in a rollout, in both orders: an instance that knows one secret beside one that knows both. */
export const NEIGHBOURS: readonly (readonly [Step, Step])[] = [
  ...ORDERS,
  [Step.Before, Step.Prepared],
  [Step.Prepared, Step.Before],
  [Step.After, Step.Rotated],
  [Step.Rotated, Step.After],
];

/** The digests an instance at `step` holds of the business key `order`. */
export function digestsAt(
  step: Step,
  order: string,
): { readonly businessKey: string; readonly previousBusinessKey?: string } {
  const [old, next] = [`old-${order}`, `new-${order}`];
  switch (step) {
    case Step.Before:
      return { businessKey: old };
    case Step.Prepared:
      return { businessKey: old, previousBusinessKey: next };
    case Step.Rotated:
      return { businessKey: next, previousBusinessKey: old };
    case Step.After:
      return { businessKey: next };
  }
}

/** A gate before the commit of a connection's transactions, every read and write of theirs done. */
export interface CommitGate {
  /** Settles once a transaction has come to its commit, or has met a conflict and runs again. */
  readonly met: Promise<void>;
  /** Lets every transaction commit, from now on too. */
  readonly open: () => void;
}

/** Puts a gate before the commits of `connection`'s transactions from now on: no timer decides that two of them met. */
export function gateCommits(connection: MongoConnection): CommitGate {
  const [met, opened] = [settled(), settled()];
  const inTransaction = connection.inTransaction.bind(connection);
  connection.inTransaction = (work) => {
    let attempts = 0;
    return inTransaction(async (transaction) => {
      attempts += 1;
      if (attempts > 1) met.settle();
      const result = await work(transaction);
      met.settle();
      await opened.promise;
      return result;
    });
  };
  return { met: met.promise, open: opened.settle };
}

/**
 * Puts a gate behind the first read of each of `connection`'s transactions from now on: its snapshot is open and older than
 * whatever commits before the gate opens. A transaction that a conflict runs again finds the gate open.
 */
export function gateSnapshots(connection: MongoConnection): CommitGate {
  const [met, opened] = [settled(), settled()];
  const inTransaction = connection.inTransaction.bind(connection);
  connection.inTransaction = (work) =>
    inTransaction(async (transaction) => {
      const { db, session } = transaction;
      await db.collection(Collections.OutboundCalls).findOne({}, { session });
      met.settle();
      await opened.promise;
      return work(transaction);
    });
  return { met: met.promise, open: opened.settle };
}

/** A promise settled from outside. */
function settled(): { readonly promise: Promise<void>; readonly settle: () => void } {
  const ends: (() => void)[] = [];
  const promise = new Promise<void>((resolve) => {
    ends.push(resolve);
  });
  return {
    promise,
    settle: () => {
      for (const end of ends) end();
    },
  };
}

/** One instance's stores. */
export interface Instance {
  readonly connection: MongoConnection;
  readonly calls: MongoOutboundCallRepository;
  readonly effects: MongoFencedEffectRepository;
  readonly leases: MongoExecutionLeaseRepository;
}

/** One instance's stores on `database`, with a client of its own. */
export async function instanceOn(database: TestDatabase, id: string): Promise<Instance> {
  const connection = await instanceConnection(database, id);
  const time = new StoreClock(StoreTimeSource.Test, new VirtualClock());
  return {
    connection,
    calls: new MongoOutboundCallRepository(connection, time),
    effects: new MongoFencedEffectRepository(connection, time),
    leases: new MongoExecutionLeaseRepository(connection, time, new TestApplicationContext(id)),
  };
}

/** Two instances on `database`. */
export const pairOn = (database: TestDatabase): Promise<[Instance, Instance]> =>
  Promise.all([instanceOn(database, "instance-1"), instanceOn(database, "instance-2")]);

/** The key of business key `order` in the tree `root`, made at `step`, under a lease `instance` takes. */
export async function keyAt(
  instance: Instance,
  step: Step,
  { root, order, tenantId = "default" }: { root: string; order: string; tenantId?: string },
): Promise<EffectKey> {
  const lease = await instance.leases.acquire(tenantId, root, hours(1));
  if (lease === undefined) throw new Error(`the lease of ${root} is held`);
  return effectKeyForTesting({
    // the public format of a scope key: each part URI-encoded, and a root here is named after its steps
    scopeKey: `${encodeURIComponent(tenantId)}:${encodeURIComponent(root)}`,
    tenantId,
    leaseExecutionId: root,
    token: lease.token,
    idempotencyKey: `${root}:charge-action:1`,
    name: "charge",
    ...digestsAt(step, order),
    fingerprint: "print",
    origin: { executionId: root, nodeId: "charge-action", visitNumber: 1 },
  });
}

/** The intent `key`'s step records, owned by its tree. */
export const intentOf = (key: EffectKey): OutboundCallIntent => ({
  rootExecutionId: key.leaseExecutionId,
  executionId: key.leaseExecutionId,
  workflow: "charge-workflow",
  target: "payments",
  operation: "charge",
  idempotencyKey: `${key.idempotencyKey}:${key.name}`,
  request: '{"orderId":"order-7"}',
  attempt: 1,
  attemptOwner: ownerOf(key),
  step: { nodeId: "charge-action", visitNumber: 1 },
});

/** The attempt owner of the intent `key` records. */
export const ownerOf = (key: EffectKey): string => `owner-${key.leaseExecutionId}`;

/** What the state of a call's record is, as a compare-and-set names it. */
export const stateOf = ({
  status,
  attempt,
  attemptOwner,
}: OutboundCallRecord): OutboundCallState => ({
  status,
  attempt,
  attemptOwner,
});

/** The erasure of everything of `tenantId`. */
export const tenantErasure = (tenantId: string): ErasureTarget => ({
  scope: { kind: ErasureKind.Tenant, tenantId },
  keys: () => Promise.resolve({ roots: [], threads: [] }),
});
