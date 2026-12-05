import type {
  FrameworkHold,
  FrameworkHoldRequest,
  HeldTreePage,
  HeldTreeQuery,
  NewStatusTransition,
} from "@agboss/core";
import type { ExecutionTree } from "@agboss/core/stores";
import { clearedHold, heldTreesOf, latchedLift, raisedHold } from "./framework-hold.js";
import { marked } from "./lease-marks.js";
import { MongoLeaseMarks } from "./mongo-lease-marks.repository.js";

/**
 * The framework's hold of a tree on the lease store (agbossjs/agboss#1458, ADR-0040): the base of
 * `MongoExecutionLeaseRepository`, as `SqliteHoldLeases` is of the SQLite store. Each call is one update
 * of the tree's fence document (`framework-hold.ts`); a raise and a clear carry the thread's history
 * document, so they run in a transaction, and a raise reads the root's lease token under the lease
 * document's lock to fence it.
 */
export abstract class MongoHoldLeases extends MongoLeaseMarks {
  raiseFrameworkHold(
    tree: ExecutionTree,
    request: FrameworkHoldRequest,
    transition?: NewStatusTransition,
  ): Promise<FrameworkHold> {
    const write = { clock: this.clock, transition };
    return marked(
      this.connection,
      write,
      "raiseFrameworkHold",
      (scope) => raisedHold(scope, tree, { request, clock: this.clock, transition }),
      true,
    );
  }

  latchHoldLift(tree: ExecutionTree): Promise<FrameworkHold | undefined> {
    const write = { clock: this.clock };
    return marked(this.connection, write, "latchHoldLift", (scope) =>
      latchedLift(scope, tree, this.clock.now().getTime()),
    );
  }

  clearFrameworkHold(tree: ExecutionTree, transition?: NewStatusTransition): Promise<void> {
    const write = { clock: this.clock, transition };
    return marked(this.connection, write, "clearFrameworkHold", (scope) =>
      clearedHold(scope, tree, write),
    );
  }

  listFrameworkHolds(query: HeldTreeQuery): Promise<HeldTreePage> {
    return heldTreesOf({ db: this.connection.db }, query);
  }
}
