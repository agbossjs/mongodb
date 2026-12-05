import { ErasureKind } from "@agboss/core";
import type { ClientSession, Db } from "mongodb";
import { blocksOf } from "./erasure-jobs.js";

/** The block an unfinished erasure of a tenant, owner or thread holds, and the check a start makes against it (agbossjs/agboss#1471). */

/** Whether an unfinished erasure blocks a start with these keys. */
export async function isStartBlocked(
  db: Db,
  session: ClientSession,
  start: {
    readonly tenantId: string;
    readonly ownerId?: string | undefined;
    readonly threadId?: string | undefined;
  },
): Promise<boolean> {
  const found = await blocksOf(db).findOne(
    {
      tenantId: start.tenantId,
      $or: [
        { kind: ErasureKind.Tenant },
        ...(start.ownerId === undefined
          ? []
          : [{ kind: ErasureKind.Owner, ownerId: start.ownerId }]),
        ...(start.threadId === undefined
          ? []
          : [{ kind: ErasureKind.Thread, threadId: start.threadId }]),
      ],
    },
    { session, projection: { _id: 1 } },
  );
  return found !== null;
}
