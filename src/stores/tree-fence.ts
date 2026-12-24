import type { PendingSteer } from "@agboss/core";
import type { ClientSession, Collection, Db, Document } from "mongodb";
import { Collections } from "../connection/collections.js";
import { treeIdOf } from "./keys.js";
import { literal } from "./store-time.js";

/**
 * The tree's fence document (agbossjs/agboss#1336, ADR-0037): `agboss_tree_fences`, one document per
 * tree `(tenantId, rootExecutionId)` that carries the tree's marks — the cancel request, the stop, the
 * external pause with its fence (`fencedThroughToken`), the framework's hold and the irreversible
 * `erasedAt` of an erasure — and that **no lease operation writes**: acquire, renew, release, retire,
 * yield and reclaim touch the lease document only, so a root's renewal never meets the fenced writes
 * of its children, which write this document (`fenceChecks`) to lock the marks they read. A mark made
 * before the tree's first `acquire` makes the fence document and no lease document: the acquire is
 * token 1 and no takeover.
 */

/** The tree's tenant and root: the key of the fence document. */
export interface Tree {
  readonly tenantId: string;
  readonly rootExecutionId: string;
}

/** The fence document. Every mark is monotone: no update unsets one, except the pause and the hold, which have their own lift. */
export interface FenceDocument {
  _id: string;
  tenantId: string;
  rootExecutionId: string;
  /** The store's time of the tree's first cancel request: permanent. */
  cancelRequestedAt?: Date;
  /** The tree's stop (agbossjs/agboss#1341b): when it was first requested, and how — only escalates. */
  stopRequestedAt?: Date;
  stopMode?: "after-step" | "immediate";
  /** The external pause (#1341c): set by `requestPause`, lifted by `unpause`. */
  isExternallyPaused?: boolean;
  externalPauseReason?: string;
  externalPauseMode?: "after-step" | "immediate";
  /** The highest token of the root's lease an `Immediate` pause fenced: `$max`, never lowered, never cleared. */
  fencedThroughToken?: number;
  /** The framework's hold (agbossjs/agboss#1458): why, by which build, when raised and lifted (ms), how often raised; `null` when none. */
  holdReason?: string | null;
  holdBuild?: string | null;
  heldAt?: number | null;
  liftAt?: number | null;
  holdEpoch?: number;
  /** The tree's owner and thread, as its first keyed claim carried them (agbossjs/agboss#1471): how an erasure reaches it. */
  ownerId?: string | null;
  threadId?: string | null;
  /** An operator's pending directive (agbossjs/agboss#1529): no actor; removed by its clear, nulled by an erasure. */
  pendingSteer?: PendingSteer | null;
  /** When the tree was erased (agbossjs/agboss#1471): irreversible, refuses every fenced write. */
  erasedAt?: Date | null;
  /** How many fenced writes of the tree locked this document (a write nothing reads). */
  fenceChecks?: number;
}

/** The fence documents. */
export const fencesOf = (db: Db): Collection<FenceDocument> =>
  db.collection<FenceDocument>(Collections.TreeFences);

/** A field of the seed: kept when the document has it, else the seed's value (an update pipeline's `$setOnInsert`). */
export const orSeed = (field: string, seed: unknown): Document => ({
  $ifNull: [`$${field}`, seed],
});

/** The stage that makes a fence document of the tree where there is none and changes nothing of one that is there. */
export function seedStages(tree: Tree): Document[] {
  return [
    {
      $set: {
        tenantId: orSeed("tenantId", literal(tree.tenantId)),
        rootExecutionId: orSeed("rootExecutionId", literal(tree.rootExecutionId)),
      },
    },
  ];
}

/** The stage that counts a fenced write: a real change every time, never a no-op the server skips without locking. */
export const COUNT_CHECK: Document = {
  $set: { fenceChecks: { $add: [{ $ifNull: ["$fenceChecks", 0] }, 1] } },
};

/**
 * The fence a reclaimed lease inherits (agbossjs/agboss#1341c, #1458), in the transaction that writes the lease: while the
 * tree is paused `Immediate` from outside or held by the framework, the fence rises to `token` (`$max`, never lowered), so
 * a write on the reclaimed token is refused like any other. Under an `AfterStep` pause, after an unpause or with none it stays.
 */
export async function inheritFence(
  db: Db,
  session: ClientSession,
  tree: Tree,
  token: number,
): Promise<void> {
  await fencesOf(db).updateOne(
    {
      _id: treeIdOf(tree.tenantId, tree.rootExecutionId),
      // an Immediate pause or a framework hold (`raisedFenceOnReclaim` of the core's SQLite store)
      $or: [
        { isExternallyPaused: true, externalPauseMode: "immediate" },
        { holdReason: { $type: "string" } },
      ],
    },
    [
      {
        $set: { fencedThroughToken: { $max: [{ $ifNull: ["$fencedThroughToken", 0] }, token] } },
      },
    ],
    { session },
  );
}
