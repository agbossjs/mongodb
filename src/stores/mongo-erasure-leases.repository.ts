import type {
  ActorRewriteRecord,
  ErasureCancelOutcome,
  ErasureJob,
  ScopedTreePage,
} from "@agboss/core";
import { MongoHoldLeases } from "./mongo-hold-leases.repository.js";

/** What every erasure call of the lease store answers until the erasure is written (agbossjs/agboss#1469, #1471). */
const notWritten = (): Error =>
  new Error("erasure is not implemented in @agboss/mongodb yet (agbossjs/mongodb#55)");

/**
 * The erasure state of the lease store (agbossjs/agboss#1469, #1471): the base of
 * `MongoExecutionLeaseRepository`. Written as `SqliteErasureLeases` is — durable jobs, the blocks that
 * refuse new executions, the irreversible `erasedAt` of the fence document — in the next commit; until
 * then every call refuses (fail closed: nothing is erased, nothing is reported erased).
 */
export abstract class MongoErasureLeases extends MongoHoldLeases {
  openErasure(): Promise<ErasureJob> {
    return Promise.reject(notWritten());
  }

  actorRewriteOf(): Promise<ActorRewriteRecord | undefined> {
    return Promise.reject(notWritten());
  }

  erasureJobOf(): Promise<ErasureJob | undefined> {
    return Promise.reject(notWritten());
  }

  unfinishedErasures(): Promise<readonly ErasureJob[]> {
    return Promise.reject(notWritten());
  }

  claimErasure(): Promise<ErasureJob | undefined> {
    return Promise.reject(notWritten());
  }

  saveErasureState(): Promise<boolean> {
    return Promise.reject(notWritten());
  }

  finishErasure(): Promise<boolean> {
    return Promise.reject(notWritten());
  }

  cancelErasure(): Promise<ErasureCancelOutcome> {
    return Promise.reject(notWritten());
  }

  treesOfScope(): Promise<ScopedTreePage> {
    return Promise.reject(notWritten());
  }

  markErased(): Promise<boolean> {
    return Promise.reject(notWritten());
  }
}
