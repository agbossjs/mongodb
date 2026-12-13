import {
  StatusTrigger,
  ThreadStatus,
  type NewStatusTransition,
  type ThreadStatusTransition,
} from "@agboss/core";
import type { StatusContext } from "@agboss/core/stores";

/** The rules of which write is a status change (agbossjs/agboss#1341d, #1529), restated from the core's public enums. */

/** The statuses a stop or a cancel under way keeps the thread in while its record moves through `running`. */
export const ENDING: readonly (ThreadStatus | undefined)[] = [
  ThreadStatus.Stopping,
  ThreadStatus.Cancelling,
];

/** The reason, actor and lease token of a command's context, those it gave. */
export const detailsOf = (
  context: StatusContext | undefined,
): Pick<StatusContext, "reason" | "actor" | "leaseToken"> => ({
  ...(context?.reason === undefined ? {} : { reason: context.reason }),
  ...(context?.actor === undefined ? {} : { actor: context.actor }),
  ...(context?.leaseToken === undefined ? {} : { leaseToken: context.leaseToken }),
});

/** Whether `next` leaves the status as it was — never a steer's, which changes no status: its document is the event itself (#1529). */
export const isUnchanged = (
  next: NewStatusTransition,
  last: ThreadStatusTransition | undefined,
): boolean => last?.toStatus === next.toStatus && next.trigger !== StatusTrigger.Steer;
