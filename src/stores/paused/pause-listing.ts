import { assertValidInstant, type PauseFilter } from "@agboss/core/stores";
import type { Filter } from "mongodb";
import type { PauseDocument } from "./pause-documents.js";

/** What a pause listing selects (#1307e, agbossjs/agboss#1520): its filter checked, and as a MongoDB filter. */

/** Throws unless the filter names at least one status and its texts are texts (never an operator document). */
export function assertPauseFilter(filter: PauseFilter): void {
  if (filter.statuses.length === 0) throw new TypeError("a pause filter names at least one status");
  assertValidInstant(filter.expiresBefore, "expiresBefore");
  for (const [name, value] of Object.entries({
    target: filter.target,
    channel: filter.channel,
    assignee: filter.assignee,
    externalRef: filter.externalRef,
    pauseId: filter.pauseId,
  }))
    if (value !== undefined && typeof value !== "string")
      throw new TypeError(`a pause filter's ${name} is a text`);
}

/**
 * What a listing selects, whatever the tenant (#1307e): the statuses, the target, the deadline
 * bound, the channel's name, who has the pause (`assignees` is the stored pool: a text matches any
 * member), the reference its channel gave it and the pause's own id (#1520). The reference names `$exists` beside the value:
 * the partial index `by_external_ref` holds only documents that have one.
 */
export function listingFilter(filter: PauseFilter): Filter<PauseDocument> {
  return {
    status: { $in: [...filter.statuses] },
    ...(filter.target === undefined ? {} : { target: filter.target }),
    ...(filter.expiresBefore === undefined ? {} : { expiresAt: { $lt: filter.expiresBefore } }),
    ...(filter.channel === undefined ? {} : { channel: filter.channel }),
    ...(filter.assignee === undefined ? {} : { assignees: filter.assignee }),
    ...(filter.externalRef === undefined
      ? {}
      : { externalRef: { $eq: filter.externalRef, $exists: true } }),
    // agbossjs/agboss#1520: the pause of that id (a tenant's: across tenants several may have it), `by_pause_id`
    ...(filter.pauseId === undefined ? {} : { pauseId: { $eq: filter.pauseId } }),
  };
}

/** What a tenant's page selects: its listing, in that tenant only. */
export function tenantFilter(tenantId: string, filter: PauseFilter): Filter<PauseDocument> {
  return { tenantId, ...listingFilter(filter) };
}
