import { ErasureKind, type ErasureOpen, type ErasureSelector } from "@agboss/core";

/**
 * The text of a selector's block and identity (the core's `blockKeyOf` and `selectorKeyOf`): one active job per
 * tenant, owner, thread or actor hash. TODO(core-export): `selectorKeyOf` and `lookupHashesOfOpen` of
 * `@agboss/core/stores`, the core's text.
 */
export function selectorKeyOf(selector: ErasureSelector): string {
  if (selector.kind === ErasureKind.Actor)
    return JSON.stringify([selector.tenantId, selector.kind, selector.lookupHash]);
  return JSON.stringify([
    selector.tenantId,
    selector.kind,
    selector.kind === ErasureKind.Owner ? selector.ownerId : "",
    selector.kind === ErasureKind.Thread ? selector.threadId : "",
  ]);
}

/** The lookup hashes of an actor request: an unfinished job under any is the same job. */
export const lookupHashesOfOpen = (actor: NonNullable<ErasureOpen["actor"]>): readonly string[] =>
  actor.rewrites.map((rewrite) => rewrite.lookupHash);
