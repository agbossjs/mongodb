import type { SteerRecorded, SteerRecording } from "@agboss/core";
import type { CancelRequestArgs, ExecutionTree } from "@agboss/core/stores";
import { MongoExecutionLeaseRepository } from "../../src/index.js";
import { treeIdOf } from "../../src/stores/keys.js";
import { fencesOf } from "../../src/stores/tree-fence.js";

/**
 * Broken lease stores of 0.1.3 the contract suites must catch (`sabotage.test.ts`): a cancel bound to a hold's epoch that
 * marks whatever the hold (agbossjs/agboss#1552), and a steer written with none of its refusals checked (#1529).
 */

/** A bound cancel that drops its bound: it marks a tree lifted, cleared, held again or never held. */
export class UnboundCancelLeases extends MongoExecutionLeaseRepository {
  override requestCancel(...[tree, transition]: CancelRequestArgs): Promise<boolean> {
    return super.requestCancel(tree, transition);
  }
}

/** A steer that checks nothing: a cancelled, stopped or held tree takes the directive. */
export class UncheckedSteerLeases extends MongoExecutionLeaseRepository {
  override async recordSteer(
    tree: ExecutionTree,
    recording: SteerRecording,
  ): Promise<SteerRecorded> {
    const before = await this.pendingSteerOf(tree);
    await fencesOf(this.connection.db).updateOne(
      { _id: treeIdOf(tree.tenantId, tree.rootExecutionId) },
      { $set: { ...tree, pendingSteer: JSON.parse(JSON.stringify(recording.steer)) as never } },
      { upsert: true },
    );
    return { superseded: before?.claimKey === undefined ? before : undefined };
  }
}
