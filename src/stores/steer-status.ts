import { StatusTrigger, ThreadStatus, type SteerTransition } from "@agboss/core";
import type { ClientSession, Db } from "mongodb";
import { appendStatus, lastOf } from "./status-log.js";

/**
 * A steer's status-history document (agbossjs/agboss#1529) in the caller's transaction: the thread's last
 * status kept (`running` for a thread with none), the trigger `steer`, the actor guarded as every actor is.
 */
export async function appendSteerStatus(
  db: Db,
  session: ClientSession,
  steer: SteerTransition,
  at: Date,
): Promise<void> {
  const last = await lastOf(db, session, steer);
  await appendStatus(
    db,
    session,
    {
      tenantId: steer.tenantId,
      threadId: steer.threadId,
      toStatus: last?.toStatus ?? ThreadStatus.Running,
      trigger: StatusTrigger.Steer,
      actor: steer.actor,
      reason: steer.reason,
    },
    at,
  );
}
