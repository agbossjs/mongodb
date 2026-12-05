import { ExecutionError, type ExecutionIdentity } from "@agboss/core";
import type { ClientSession, Db } from "mongodb";
import { describe, expect, it } from "vitest";
import { claimedWithKeys } from "../../src/stores/erasure/erasure-claim.js";
import { idOf } from "../../src/stores/keys.js";

/**
 * agbossjs/agboss#1471: a claim that names another owner's thread is refused (`ExecutionError.ThreadOwnerMismatch`), as on
 * PostgreSQL — so every thread an owner runs has that owner on its thread document, the record an owner's erasure selects by
 * (fake database, no server).
 */
function database(threads: Readonly<Record<string, string | null>>): Db {
  const collection = (name: string) => ({
    findOne: (filter: { _id: string }) =>
      Promise.resolve(
        name === "agboss_threads" && filter._id in threads
          ? { _id: filter._id, owner: threads[filter._id] }
          : null,
      ),
    insertOne: () => Promise.resolve({}),
    updateOne: () => Promise.resolve({}),
  });
  return { collection } as never;
}

const SESSION = {} as ClientSession;
const claim = (ownerId: string | undefined): ExecutionIdentity => ({
  executionId: "run-1",
  tenantId: "default",
  ownerId,
  threadId: "t1",
});

describe("the claim and the thread's owner", () => {
  const db = database({ [idOf("default", "t1")]: "o1" });

  it("refuses another owner's thread", async () => {
    await expect(claimedWithKeys(db, SESSION, claim("o2"))).rejects.toBeInstanceOf(
      ExecutionError.ThreadOwnerMismatch,
    );
  });

  it("takes the owner's own thread, a thread with no document, a thread with no owner and a claim with no owner", async () => {
    expect(await claimedWithKeys(db, SESSION, claim("o1"))).toBe(true);
    expect(await claimedWithKeys(database({}), SESSION, claim("o2"))).toBe(true);
    expect(
      await claimedWithKeys(database({ [idOf("default", "t1")]: null }), SESSION, claim("o2")),
    ).toBe(true);
    expect(await claimedWithKeys(db, SESSION, claim(undefined))).toBe(true);
  });
});
