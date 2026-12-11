import { ExecutionError } from "@agboss/core";
import type { ClientSession } from "mongodb";
import { describe, expect, it } from "vitest";
import { notedThreadOwner } from "../../src/stores/erasure/thread-owners.js";

/**
 * agbossjs/agboss#1471: the owner of a thread is recorded once, by the claim (fake database, no server): inserted if absent, a
 * null owner set once, another owner refused (`ExecutionError.ThreadOwnerMismatch`) — so every claimed thread has an owner on
 * record, a thread with no document yet too, which is what an owner's erasure selects its threads by.
 */
function database(initial: Record<string, string | null>) {
  const owners = new Map(Object.entries(initial));
  const collection = {
    updateOne: (
      filter: { _id: string; owner?: null },
      update: { $setOnInsert?: { owner: string | null }; $set?: { owner: string } },
    ) => {
      const has = owners.has(filter._id);
      if (update.$setOnInsert !== undefined) {
        if (!has) owners.set(filter._id, update.$setOnInsert.owner);
        return Promise.resolve({ matchedCount: has ? 1 : 0 });
      }
      const matches = has && owners.get(filter._id) === null;
      if (matches && update.$set !== undefined) owners.set(filter._id, update.$set.owner);
      return Promise.resolve({ matchedCount: matches ? 1 : 0 });
    },
    findOne: (filter: { _id: string }) =>
      Promise.resolve(owners.has(filter._id) ? { owner: owners.get(filter._id) } : null),
  };
  return { db: { collection: () => collection } as never, owners };
}

const SESSION = {} as ClientSession;
const at = (ownerId: string | undefined) => ({ tenantId: "default", threadId: "t1", ownerId });

describe("the owner of a thread", () => {
  it("is written by the first claim that names one, with no thread document needed", async () => {
    const { db, owners } = database({});

    await notedThreadOwner(db, SESSION, at("o1"));

    expect([...owners.values()]).toEqual(["o1"]);
  });

  it("a claim with no owner leaves a null that a later owner sets once", async () => {
    const { db, owners } = database({});

    await notedThreadOwner(db, SESSION, at(undefined));
    expect([...owners.values()]).toEqual([null]);
    await notedThreadOwner(db, SESSION, at("o1"));
    expect([...owners.values()]).toEqual(["o1"]);
  });

  it("refuses another owner's thread and keeps the first owner", async () => {
    const { db, owners } = database({});
    await notedThreadOwner(db, SESSION, at("o1"));

    await expect(notedThreadOwner(db, SESSION, at("o2"))).rejects.toBeInstanceOf(
      ExecutionError.ThreadOwnerMismatch,
    );
    await notedThreadOwner(db, SESSION, at("o1"));
    await notedThreadOwner(db, SESSION, at(undefined));
    expect([...owners.values()]).toEqual(["o1"]);
  });
});
