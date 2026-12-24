import type { EffectKey } from "@agboss/core/stores";
import type { ClientSession, Collection } from "mongodb";
import { idsOf } from "../key-entry.js";
import {
  moveOf,
  type AsRead,
  type Change,
  type OutboundCallDocument,
} from "./outbound-call-documents.js";

/**
 * The compare-and-set of `key`'s document, in the caller's fenced transaction: `true` when it changed one. While a secret
 * is replaced the document may have the previous digest's `_id` (agbossjs/agboss#1628): that one is tried when the key's own
 * has no such document, and its state and attempt owner say it is the one the caller read.
 */
export async function isMoved(
  calls: Collection<OutboundCallDocument>,
  key: EffectKey,
  from: AsRead,
  change: Change,
  session: ClientSession,
): Promise<boolean> {
  for (const id of idsOf(key)) {
    const { filter, update } = moveOf(key, from, change, id);
    const moved = await calls.updateOne(filter, update, { session });
    if (moved.matchedCount === 1) return true;
  }
  return false;
}
