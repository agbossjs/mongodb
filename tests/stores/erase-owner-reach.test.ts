/**
 * An owner's erasure reaches the documents of the threads its records say it holds, also those that carry no owner (an
 * A2A task made with no owner is stored with ownerId ""), and never a foreign owner's document of a same-named thread (pending
 * until the Docker stage: a real MongoDB).
 */
import { ErasureKind } from "@agboss/core";
import type { Document } from "mongodb";
import { beforeEach, describe, expect, it } from "vitest";
import { Collections, MongoA2ATaskRepository } from "../../src/index.js";
import { instanceConnection } from "../contracts/mongodb-store.js";
import { emptyAll, testDatabase } from "../support/database.js";

const database = testDatabase();
type Doc = Document & { _id: string };
beforeEach(() => emptyAll(database.url()));

describe("an owner's erasure and the threads its records name", () => {
  async function arranged() {
    const connection = await instanceConnection(database, "instance-1");
    const tasks = connection.db.collection<Doc>(Collections.A2ATasks);
    const task = (taskId: string, tenantId: string, ownerId: string, contextId: string) => ({
      _id: `${tenantId}/${taskId}`,
      endpoint: "e",
      tenantId,
      taskId,
      ownerId,
      contextId,
    });
    // the owners of threads on record: t1 is o1's, t2 is o2's, t3 is o1's and was claimed but never appended to
    const owners = connection.db.collection<Doc>(Collections.ThreadOwners);
    await owners.insertMany([
      { _id: "default/t1", tenantId: "default", threadId: "t1", owner: "o1" },
      { _id: "default/t2", tenantId: "default", threadId: "t2", owner: "o2" },
      { _id: "default/t3", tenantId: "default", threadId: "t3", owner: "o1" },
    ]);
    await tasks.insertMany([
      task("own", "default", "o1", "t1"),
      task("ownerless", "default", "", "t1"),
      // o1 claims t2, which o2 holds: o2's documents there are never o1's to erase
      task("claims-foreign-thread", "default", "o1", "t2"),
      task("foreign-in-t1", "default", "o2", "t1"),
      task("foreign", "default", "o2", "t2"),
      task("ownerless-in-foreign", "default", "", "t2"),
      task("other-tenant", "t-b", "", "t1"),
      task("ownerless-claimed-only", "default", "", "t3"),
    ]);
    const erased = await new MongoA2ATaskRepository(connection).eraseData({
      scope: { kind: ErasureKind.Owner, tenantId: "default", ownerId: "o1" },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });
    const left = (await tasks.find().toArray()).map((one) => String(one.taskId)).sort();
    return { erased, left };
  }

  it("erases the owner's own documents and its null-owner documents in its threads", async () => {
    const { left } = await arranged();
    expect(left).not.toContain("own");
    expect(left).not.toContain("ownerless");
    // a thread claimed and never appended to has no Threads document: its null-owner documents go all the same
    expect(left).not.toContain("ownerless-claimed-only");
  });

  it("never touches another owner's documents, in a thread the erased owner merely claimed or its own, nor another tenant's", async () => {
    const { left } = await arranged();
    expect(left).toEqual(
      expect.arrayContaining(["foreign", "foreign-in-t1", "ownerless-in-foreign", "other-tenant"]),
    );
  });
});
