import type { ErasureOpen } from "@agboss/core";

/**
 * TODO(core-export): `lookupHashesOfOpen` is not exported by the core yet (asked of the coordinator); `selectorKeyOf` is the
 * core's own, `@agboss/core/stores`.
 */
/** The lookup hashes of an actor request: an unfinished job under any is the same job. */
export const lookupHashesOfOpen = (actor: NonNullable<ErasureOpen["actor"]>): readonly string[] =>
  actor.rewrites.map((rewrite) => rewrite.lookupHash);
