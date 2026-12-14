import { InterruptMode, type PauseMarks, type TreeMarks } from "@agboss/core";
import type { Db } from "mongodb";
import { z } from "zod";
import { HOLD_PROJECTION, HoldFields, holdOf } from "./hold-fields.js";
import { treeIdOf } from "./keys.js";
import { fencesOf, type Tree } from "./tree-fence.js";

/** The marks of a tree as its fence document carries them (agbossjs/agboss#1341b, #1341c, #1458), read in one read. */

const Marks = HoldFields.extend({
  cancelRequestedAt: z.date().optional(),
  stopMode: z.enum(InterruptMode).optional(),
  isExternallyPaused: z.boolean().optional(),
  externalPauseReason: z.string().optional(),
  externalPauseMode: z.enum(InterruptMode).optional(),
  fencedThroughToken: z.number().int().optional(),
});

/** The fields the marks read. */
const MARK_FIELDS = {
  ...HOLD_PROJECTION,
  cancelRequestedAt: 1,
  stopMode: 1,
  isExternallyPaused: 1,
  externalPauseReason: 1,
  externalPauseMode: 1,
  fencedThroughToken: 1,
} as const;

const pauseOf = (marks: z.infer<typeof Marks>): PauseMarks => ({
  ...(holdOf(marks) === undefined ? {} : { hold: holdOf(marks) }),
  ...(marks.isExternallyPaused === true
    ? {
        pause: {
          ...(marks.externalPauseReason === undefined ? {} : { reason: marks.externalPauseReason }),
          mode:
            marks.externalPauseMode === InterruptMode.Immediate
              ? InterruptMode.Immediate
              : InterruptMode.AfterStep,
        },
      }
    : {}),
  ...(marks.fencedThroughToken === undefined
    ? {}
    : { fencedThroughToken: marks.fencedThroughToken }),
});

/** Both marks and the pause of the tree's lease document, in one read. */
export async function marksOf(db: Db, tree: Tree): Promise<TreeMarks> {
  const found = await fencesOf(db).findOne(
    { _id: treeIdOf(tree.tenantId, tree.rootExecutionId) },
    { projection: MARK_FIELDS },
  );
  if (found === null) return { isCancelRequested: false };
  const marks = Marks.parse(found);
  return {
    isCancelRequested: marks.cancelRequestedAt !== undefined,
    ...(marks.stopMode === undefined ? {} : { stop: { mode: marks.stopMode } }),
    ...pauseOf(marks),
  };
}

/** The tree's external pause and its fence, and the framework's hold beside them (#1458). */
export async function pauseMarksOf(db: Db, tree: Tree): Promise<PauseMarks> {
  const marks = await marksOf(db, tree);
  return {
    ...(marks.hold === undefined ? {} : { hold: marks.hold }),
    ...(marks.pause === undefined ? {} : { pause: marks.pause }),
    ...(marks.fencedThroughToken === undefined
      ? {}
      : { fencedThroughToken: marks.fencedThroughToken }),
  };
}
