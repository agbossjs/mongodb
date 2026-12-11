import {
  ErasureKind,
  ErasureStatus,
  type ErasureCancelOutcome,
  type ErasureJob,
  type ErasureOpen,
  type ErasureSelector,
} from "@agboss/core";
import type { ClientSession, Collection, Db, Document, Filter } from "mongodb";

import { Collections } from "../../connection/collections.js";
import { jobOf, type BlockDocument, type JobDocument } from "./erasure-job-documents.js";
import { lookupHashesOfOpen, selectorKeyOf } from "@agboss/core/stores";

/**
 * The durable erasure jobs and their blocks on MongoDB (agbossjs/agboss#1469, #1471, ADR-0037):
 * `agboss_erasure_jobs` — one document per request — and `agboss_erasure_blocks`, the block an unfinished
 * scope holds. Every transition is one conditional single-document update (`status NOT IN
 * ('completed','cancelled')`, the runner's epoch and lease), so of two runners, or of a cancel and a runner
 * that moves a job to phase 2, exactly one wins; the transitions that also release the block run in one
 * transaction with it. Ids and counts only: a job's `state` is the engine's JSON, never a payload.
 */

const jobsOf = (db: Db): Collection<JobDocument> =>
  db.collection<JobDocument>(Collections.ErasureJobs);
export const blocksOf = (db: Db): Collection<BlockDocument> =>
  db.collection<BlockDocument>(Collections.ErasureBlocks);

/** Jobs that still have work (and hold their block). */
export const UNFINISHED = {
  status: { $nin: [ErasureStatus.Completed, ErasureStatus.Cancelled] },
} as const;

/** The unfinished job of the request's selector (an actor's: under any of its lookup hashes, the key may have rotated). */
async function unfinishedOf(
  db: Db,
  session: ClientSession,
  request: ErasureOpen,
): Promise<ErasureJob | undefined> {
  const { selector } = request;
  const filter: Filter<JobDocument> =
    request.actor === undefined
      ? { selectorKey: selectorKeyOf(selector), ...UNFINISHED }
      : {
          tenantId: selector.tenantId,
          kind: ErasureKind.Actor,
          actorHash: { $in: [...lookupHashesOfOpen(request.actor)] },
          ...UNFINISHED,
        };
  const found = await jobsOf(db).findOne(filter, { session });
  return found === null ? undefined : jobOf(found);
}

/** The keys a job names its selector by: a field each, `null` where the selector has none. */
const keysOf = (selector: ErasureSelector) => ({
  ownerId: selector.kind === ErasureKind.Owner ? selector.ownerId : null,
  threadId: selector.kind === ErasureKind.Thread ? selector.threadId : null,
  actorHash: selector.kind === ErasureKind.Actor ? selector.lookupHash : null,
});

/**
 * Opens the request in the caller's transaction: its job and, for a scope, its block — or the unfinished job
 * of the same selector. An actor request starts in phase 2: it blocks nothing and drains nothing. The actor's
 * rewrite and seal are written by the caller in the same transaction (`erasure-actors.ts`).
 */
export async function openedJob(
  db: Db,
  session: ClientSession,
  request: ErasureOpen,
  now: number,
): Promise<ErasureJob> {
  const found = await unfinishedOf(db, session, request);
  if (found !== undefined) return found;
  const { selector } = request;
  const keys = keysOf(selector);
  const status =
    selector.kind === ErasureKind.Actor ? ErasureStatus.Erasing : ErasureStatus.Blocked;
  const document: JobDocument = {
    _id: request.jobId,
    tenantId: selector.tenantId,
    kind: selector.kind,
    selectorKey: selectorKeyOf(selector),
    ...keys,
    sealedActorId: request.actor?.sealedActorId ?? null,
    status,
    options: request.options,
    state: "{}",
    createdAt: now,
    epoch: 0,
    leaseUntil: 0,
  };
  await jobsOf(db).insertOne(document, { session });
  if (selector.kind !== ErasureKind.Actor)
    await blocksOf(db).insertOne(
      {
        _id: request.jobId,
        tenantId: selector.tenantId,
        kind: selector.kind,
        ownerId: keys.ownerId ?? "",
        threadId: keys.threadId ?? "",
      },
      { session },
    );
  return jobOf(document);
}

/** The job by id. */
export async function jobById(db: Db, jobId: string): Promise<ErasureJob | undefined> {
  const found = await jobsOf(db).findOne({ _id: jobId });
  return found === null ? undefined : jobOf(found);
}

/** The unfinished jobs, oldest first. */
export async function unfinishedJobs(db: Db, limit: number): Promise<readonly ErasureJob[]> {
  const found = await jobsOf(db)
    .find(UNFINISHED)
    .sort({ createdAt: 1, _id: 1 })
    .limit(limit)
    .toArray();
  return found.map(jobOf);
}

/** Takes the runner's lease: the epoch rises when the previous lease is over. */
export async function claimedJob(
  db: Db,
  jobId: string,
  until: { readonly now: number; readonly duration: number },
): Promise<ErasureJob | undefined> {
  const claimed = await jobsOf(db).findOneAndUpdate(
    { _id: jobId, ...UNFINISHED, leaseUntil: { $lte: until.now } },
    { $inc: { epoch: 1 }, $set: { leaseUntil: until.now + until.duration } },
    { returnDocument: "after" },
  );
  return claimed === null ? undefined : jobOf(claimed);
}

/** Saves the runner's progress when its epoch is the job's and its lease live. */
export async function savedJobState(
  db: Db,
  job: ErasureJob,
  next: { readonly status: ErasureStatus; readonly state: string },
  until: { readonly now: number; readonly duration: number },
): Promise<boolean> {
  const saved = await jobsOf(db).updateOne(
    { _id: job.jobId, epoch: job.epoch, ...UNFINISHED, leaseUntil: { $gt: until.now } },
    { $set: { status: next.status, state: next.state, leaseUntil: until.now + until.duration } },
  );
  return saved.matchedCount === 1;
}

/** Completes the job and releases its block, when the runner's epoch is current; the seal is wiped with it. */
export async function finishedJob(
  db: Db,
  session: ClientSession,
  job: ErasureJob,
  report: string,
): Promise<boolean> {
  const done = await jobsOf(db).updateOne(
    { _id: job.jobId, epoch: job.epoch, ...UNFINISHED },
    {
      $set: { status: ErasureStatus.Completed, state: report, leaseUntil: 0, sealedActorId: null },
    },
    { session },
  );
  if (done.matchedCount !== 1) return false;
  await blocksOf(db).deleteOne({ _id: job.jobId }, { session });
  // the thread owners go with the job, after every store's data: until then they prove what the scope's threads are
  const owners = threadOwnersOfScope(job.selector);
  if (owners !== undefined)
    await db.collection(Collections.ThreadOwners).deleteMany(owners, { session });
  return true;
}

/**
 * Calls a request off while it is in phase 1: one conditional update on `status = 'blocked'`, so of a cancel and a
 * runner that moves it to phase 2 exactly one wins; the block goes with it and the epoch is raised.
 */
export async function cancelledJob(
  db: Db,
  session: ClientSession,
  jobId: string,
): Promise<ErasureCancelOutcome> {
  const called = await jobsOf(db).updateOne(
    { _id: jobId, status: ErasureStatus.Blocked },
    {
      $set: { status: ErasureStatus.Cancelled, leaseUntil: 0, sealedActorId: null },
      $inc: { epoch: 1 },
    },
    { session },
  );
  if (called.matchedCount === 1) await blocksOf(db).deleteOne({ _id: jobId }, { session });
  const found = await jobsOf(db).findOne({ _id: jobId }, { session });
  if (found === null) return { kind: "unknown" };
  const job = jobOf(found);
  return job.status === ErasureStatus.Cancelled
    ? { kind: "cancelled", job }
    : { kind: "refused", status: job.status };
}

/** The thread-owner documents a scope's erasure removes at its end: a tenant's, an owner's, a thread's; none for an actor. */
function threadOwnersOfScope(selector: ErasureSelector): Filter<Document> | undefined {
  if (selector.kind === ErasureKind.Tenant) return { tenantId: selector.tenantId };
  if (selector.kind === ErasureKind.Owner)
    return { tenantId: selector.tenantId, owner: selector.ownerId };
  if (selector.kind === ErasureKind.Thread)
    return { tenantId: selector.tenantId, threadId: selector.threadId };
  return undefined;
}
