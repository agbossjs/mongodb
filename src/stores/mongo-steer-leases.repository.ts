import type { PendingSteer, SteerClaim, SteerRecorded, SteerRecording } from "@agboss/core";
import type { ExecutionTree } from "@agboss/core/stores";
import { settled } from "../connection/outcome.js";
import { MongoHoldLeases } from "./mongo-hold-leases.repository.js";
import { claimedSteer, clearedSteer, recordedSteer, steerOf } from "./steer.js";

/**
 * An operator's pending directive on the lease store (agbossjs/agboss#1529): the base of
 * `MongoExecutionLeaseRepository` between the hold and the erasure. `recordSteer` is one transaction (its
 * checks, the fence document and the thread's status-history document); a claim and a clear are one
 * conditional single-document command each (`steer.ts`), whose lost reply the driver retries once.
 */
export abstract class MongoSteerLeases extends MongoHoldLeases {
  recordSteer(tree: ExecutionTree, recording: SteerRecording): Promise<SteerRecorded> {
    return this.connection.inTransaction(({ db, session }) =>
      recordedSteer({ db, session }, tree, recording, this.clock),
    );
  }

  pendingSteerOf(tree: ExecutionTree): Promise<PendingSteer | undefined> {
    return steerOf(this.connection.db, tree);
  }

  claimSteer(
    tree: ExecutionTree,
    steerId: string,
    claimKey: string,
  ): Promise<SteerClaim | undefined> {
    return settled("claimSteer", () => claimedSteer(this.connection.db, tree, steerId, claimKey));
  }

  clearSteer(tree: ExecutionTree, steerId: string): Promise<PendingSteer | undefined> {
    return settled("clearSteer", () => clearedSteer(this.connection.db, tree, steerId));
  }
}
