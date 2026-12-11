import type {
  FrameworkHold,
  FrameworkHoldRequest,
  HeldTreePage,
  HeldTreeQuery,
  NewStatusTransition,
} from "@agboss/core";
import type { ExecutionTree } from "@agboss/core/stores";
import { clearedHold, heldTreesOf, latchedLift, raisedHold } from "./framework-hold.js";
import { settled } from "../connection/outcome.js";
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
    return this.connection.inTransaction(({ db, session }) =>
      raisedHold({ db, session }, tree, { request, clock: this.clock, transition }),
    );
  }

  latchHoldLift(tree: ExecutionTree): Promise<FrameworkHold | undefined> {
    return settled("latchHoldLift", () =>
      latchedLift({ db: this.connection.db }, tree, this.clock.now().getTime()),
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
