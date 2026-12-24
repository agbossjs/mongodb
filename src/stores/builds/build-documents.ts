import type { BuildRef, BuildWorkflowConfig, ExecutionBuild, StoredSnapshot } from "@agboss/core";
import { z } from "zod";

/**
 * The documents of the build store (agbossjs/agboss#1465, ADR-0043), read back validated: a document
 * that is not one fails the read, never half-read. Every key is compared byte for byte (the simple
 * collation); `_id` is the JSON array of the key's texts (`idOf`).
 */

/** A saved snapshot: once per `(application, snapshotHash)`. */
export interface SnapshotDocument {
  _id: string;
  application: string;
  snapshotHash: string;
  snapshotFormatVersion: number;
  payload: string;
  createdAt: Date;
}

/** A registered build and its rank; `workflowConfigs` by workflow name. */
export interface BuildDocument {
  _id: string;
  application: string;
  buildId: string;
  snapshotHash: string;
  buildSequence: number;
  snapshotFormatVersion: number;
  registeredAt: Date;
  /** Each workflow's version and config hash (an array: a workflow's name is never a field name). */
  workflowConfigs: (BuildWorkflowConfig & { workflow: string })[];
}

/** An instance's liveness: the build it runs and the `Clock`'s ms of its last beat. */
export interface BuildInstanceDocument {
  _id: string;
  application: string;
  instanceId: string;
  buildId: string;
  snapshotHash: string;
  beatAt: number;
  /** Whether the instance runs the background duties (#1614); a document with none is a worker's. */
  isWorker?: boolean;
}

/** The identity of the builds a root execution rests under. */
export interface ExecutionBuildDocument {
  _id: string;
  tenantId: string;
  rootExecutionId: string;
  application: string;
  startedBuildId: string;
  startedSnapshotHash: string;
  startedBuildSequence: number;
  latestBuildId: string;
  latestSnapshotHash: string;
  latestBuildSequence: number;
  unattestedReason: string | null;
  /**
   * The status of the root's record, mirrored in the transaction of every record write (agbossjs/agboss#1465),
   * so the resting executions are read by `(application, status, latestSnapshotHash, latestBuildSequence)`:
   * `paused`, `running`, any other status of an ended run, or `gone` when its thread was swept.
   */
  status: string;
}

const text = z.string();
const count = z.number().int();

const Build = z.object({
  buildId: text,
  snapshotHash: text,
  buildSequence: count,
});

/** The ref of a build document (its id, snapshot and rank). */
export const buildRefOf = (found: unknown): BuildRef => {
  const { buildId, snapshotHash, buildSequence } = Build.parse(found);
  return { buildId, snapshotHash, buildSequence };
};

const Listed = Build.extend({ registeredAt: z.date() });

/** A registered build with when it registered, in `Clock` ms. */
export const listedBuildOf = (found: unknown): BuildRef & { readonly registeredAt: number } => {
  const { registeredAt, ...build } = Listed.parse(found);
  return { ...build, registeredAt: registeredAt.getTime() };
};

const Snapshot = z.object({
  snapshotHash: text,
  snapshotFormatVersion: count,
  payload: text,
});

/** A snapshot document as the core's `StoredSnapshot`. */
export const snapshotOf = (found: unknown): StoredSnapshot => Snapshot.parse(found);

const Execution = z.object({
  application: text,
  startedBuildId: text,
  startedSnapshotHash: text,
  startedBuildSequence: count,
  latestBuildId: text,
  latestSnapshotHash: text,
  latestBuildSequence: count,
  unattestedReason: text.nullable().optional(),
});

/** An execution's document as the core's `ExecutionBuild`. */
export const executionBuildOf = (found: unknown): ExecutionBuild => {
  const stored = Execution.parse(found);
  return {
    application: stored.application,
    started: {
      buildId: stored.startedBuildId,
      snapshotHash: stored.startedSnapshotHash,
      buildSequence: stored.startedBuildSequence,
    },
    latest: {
      buildId: stored.latestBuildId,
      snapshotHash: stored.latestSnapshotHash,
      buildSequence: stored.latestBuildSequence,
    },
    ...(stored.unattestedReason == null ? {} : { unattestedReason: stored.unattestedReason }),
  };
};
