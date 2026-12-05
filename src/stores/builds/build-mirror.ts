import type { ClientSession, Db } from "mongodb";
import { Collections } from "../../connection/collections.js";
import { idOf } from "../keys.js";
import type { ExecutionBuildDocument } from "./build-documents.js";

/**
 * The record's status mirrored into the execution's build document (agbossjs/agboss#1465): written in the
 * transaction of every write of the record's status — an append, a completion, a thread's sweep — and by a stamp
 * from the record it reads, so `agboss_execution_builds` answers "which executions rest under which build" from
 * one index. A write for a run no build has stamped yet matches nothing (the stamp reads the record later).
 */

/** The status of the record of run `runId` (the root's execution id) is now `status`. */
export async function mirroredStatus(
  db: Db,
  session: ClientSession,
  run: { readonly tenantId: string; readonly runId?: string | null | undefined },
  status: string,
): Promise<void> {
  if (typeof run.runId !== "string") return;
  await db
    .collection<ExecutionBuildDocument>(Collections.ExecutionBuilds)
    .updateOne({ _id: idOf(run.tenantId, run.runId) }, { $set: { status } }, { session });
}

/** The runs of a swept thread have no record any more: they rest nowhere. */
export async function mirroredGone(
  db: Db,
  session: ClientSession,
  tenantId: string,
  runs: readonly string[],
): Promise<void> {
  if (runs.length === 0) return;
  await db
    .collection<ExecutionBuildDocument>(Collections.ExecutionBuilds)
    .updateMany(
      { tenantId, rootExecutionId: { $in: [...runs] } },
      { $set: { status: "gone" } },
      { session },
    );
}
