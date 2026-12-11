import { HoldReason, type FrameworkHold } from "@agboss/core";
import { z } from "zod";

/** What the marks read of a tree's framework hold (agbossjs/agboss#1458): the fields of its fence document, and the hold they make. */

/** The hold fields of a fence document. */
export const HoldFields = z.object({
  holdReason: z.enum(HoldReason).nullable().optional(),
  holdBuild: z.string().nullable().optional(),
  heldAt: z.number().nullable().optional(),
  liftAt: z.number().nullable().optional(),
  holdEpoch: z.number().int().optional(),
});

/** The fields the marks read of the hold. */
export const HOLD_PROJECTION = {
  holdReason: 1,
  holdBuild: 1,
  heldAt: 1,
  liftAt: 1,
  holdEpoch: 1,
} as const;

/** The hold a document carries; `undefined` when none is raised. */
export function holdOf(found: z.infer<typeof HoldFields>): FrameworkHold | undefined {
  if (found.holdReason === null || found.holdReason === undefined) return undefined;
  return {
    reason: found.holdReason,
    ...(found.holdBuild === null || found.holdBuild === undefined
      ? {}
      : { heldByBuildId: found.holdBuild }),
    heldAt: found.heldAt ?? 0,
    liftAt: found.liftAt ?? null,
    holdEpoch: found.holdEpoch ?? 1,
  };
}
