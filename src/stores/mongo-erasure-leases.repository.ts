import {
  ErasureKind,
  type ActorRewriteRecord,
  type ErasureCancelOutcome,
  type ErasureJob,
  type ErasureOpen,
  type ErasureScope,
  type ErasureStatus,
  type ScopedTreePage,
} from "@agboss/core";
import type { ExecutionTree } from "@agboss/core/stores";
import type { Milliseconds } from "@agboss/core/units";
import { settled } from "../connection/outcome.js";
import {
  assertReadable,
  endedActorJobs,
  recordedRewrite,
  rewriteById,
} from "./erasure/erasure-actors.js";
import {
  cancelledJob,
  claimedJob,
  finishedJob,
  jobById,
  openedJob,
  savedJobState,
  unfinishedJobs,
} from "./erasure/erasure-jobs.js";
import { markedErased, scopedTrees } from "./erasure/erasure-trees.js";
import { MongoSteerLeases } from "./mongo-steer-leases.repository.js";

/**
 * The erasure state of the lease store (agbossjs/agboss#1469, #1471, ADR-0037): the base of
 * `MongoExecutionLeaseRepository`, as `SqliteErasureLeases` is of the SQLite store. Jobs and blocks open,
 * move and close in single conditional commands or one short transaction (`erasure/`); the trees of a scope are
 * read from the fence documents, which an erasure keeps, so a crashed erasure finds them again; `markErased`
 * sets the irreversible `erasedAt` of a tree's fence document.
 */
export abstract class MongoErasureLeases extends MongoSteerLeases {
  openErasure(request: ErasureOpen): Promise<ErasureJob> {
    const now = this.clock.now().getTime();
    return this.connection.inTransaction(async ({ db, session }) => {
      const { selector } = request;
      if (selector.kind === ErasureKind.Tenant)
        await endedActorJobs(db, session, selector.tenantId);
      // a tenant that has a rewrite this instance's keys cannot read refuses a new actor request (fail closed)
      if (request.actor !== undefined)
        await assertReadable(db, session, selector.tenantId, request.actor.rewrites[0].keyChecks);
      const job = await openedJob(db, session, request, now);
      if (request.actor !== undefined)
        await recordedRewrite(db, session, selector.tenantId, request.actor.rewrites);
      return job;
    });
  }

  actorRewriteOf(
    tenantId: string,
    lookupHashes: readonly string[],
  ): Promise<ActorRewriteRecord | undefined> {
    return rewriteById(this.connection.db, tenantId, lookupHashes);
  }

  erasureJobOf(jobId: string): Promise<ErasureJob | undefined> {
    return jobById(this.connection.db, jobId);
  }

  unfinishedErasures(limit: number): Promise<readonly ErasureJob[]> {
    return unfinishedJobs(this.connection.db, limit);
  }

  claimErasure(jobId: string, duration: Milliseconds): Promise<ErasureJob | undefined> {
    return settled("claimErasure", () =>
      claimedJob(this.connection.db, jobId, { now: this.clock.now().getTime(), duration }),
    );
  }

  saveErasureState(
    job: ErasureJob,
    next: { readonly status: ErasureStatus; readonly state: string },
    duration: Milliseconds,
  ): Promise<boolean> {
    return settled("saveErasureState", () =>
      savedJobState(this.connection.db, job, next, { now: this.clock.now().getTime(), duration }),
    );
  }

  finishErasure(job: ErasureJob, report: string): Promise<boolean> {
    return this.connection.inTransaction(({ db, session }) =>
      finishedJob(db, session, job, report),
    );
  }

  cancelErasure(jobId: string): Promise<ErasureCancelOutcome> {
    return this.connection.inTransaction(({ db, session }) => cancelledJob(db, session, jobId));
  }

  treesOfScope(
    scope: ErasureScope,
    page: { readonly after?: string | undefined; readonly limit: number },
  ): Promise<ScopedTreePage> {
    return scopedTrees(this.connection.db, scope, page);
  }

  markErased(
    tree: ExecutionTree & {
      readonly ownerId?: string | undefined;
      readonly threadId?: string | undefined;
    },
  ): Promise<boolean> {
    const now = this.clock.now();
    return this.connection.inTransaction(({ db, session }) => markedErased(db, session, tree, now));
  }
}
