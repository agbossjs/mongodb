import { describe, expect, it } from "vitest";
import { erasedWithChildren, CHILDREN } from "../../src/stores/erasure/erase-children.js";

/**
 * agbossjs/agboss#1471, D139 on a fake database (no server): the children of a batch of parents go BEFORE the parents,
 * by the pair `(tenantId, id)`, in the one transaction the batch is written in; the next batch follows until none is left.
 */
interface Command {
  readonly name: string;
  readonly filter: unknown;
  readonly inTransaction: boolean;
}

function fakeConnection(batches: unknown[][]) {
  const commands: Command[] = [];
  let inside = false;
  const collection = (name: string) => ({
    find: () => ({
      limit: () => ({ toArray: () => Promise.resolve(batches.shift() ?? []) }),
    }),
    deleteMany: (filter: unknown, options?: { session?: unknown }) => {
      commands.push({ name, filter, inTransaction: inside && options?.session !== undefined });
      return Promise.resolve({ deletedCount: 1 });
    },
  });
  const db = { collection };
  const connection = {
    db,
    inTransaction: async (work: (t: { db: typeof db; session: object }) => Promise<unknown>) => {
      inside = true;
      try {
        return await work({ db, session: {} });
      } finally {
        inside = false;
      }
    },
  };
  return { connection: connection as never, commands };
}

describe("a parent goes with its children, in one transaction", () => {
  it("deletes the notices of the pauses of a batch by (tenantId, pauseId) before the pauses, batch by batch", async () => {
    const { connection, commands } = fakeConnection([
      [
        { _id: "a", tenantId: "t", pauseId: "p1" },
        { _id: "b", tenantId: "t", pauseId: "p2" },
      ],
      [{ _id: "c", tenantId: "t", pauseId: "p3" }],
    ]);
    const erased: Record<string, number> = {};
    const link = new Map(Object.entries(CHILDREN)).get("agboss_pause_notices");
    if (link === undefined) throw new Error("no link");

    await erasedWithChildren(
      connection,
      "agboss_pauses",
      {},
      new Map([["agboss_pause_notices", link]]),
      erased,
    );

    expect(commands).toEqual([
      {
        name: "agboss_pause_notices",
        filter: {
          $or: [
            { tenantId: "t", pauseId: "p1" },
            { tenantId: "t", pauseId: "p2" },
          ],
        },
        inTransaction: true,
      },
      { name: "agboss_pauses", filter: { _id: { $in: ["a", "b"] } }, inTransaction: true },
      {
        name: "agboss_pause_notices",
        filter: { $or: [{ tenantId: "t", pauseId: "p3" }] },
        inTransaction: true,
      },
      { name: "agboss_pauses", filter: { _id: { $in: ["c"] } }, inTransaction: true },
    ]);
    expect(erased).toEqual({ agboss_pause_notices: 2, agboss_pauses: 2 });
  });

  it("links a message to its task by tenant and task id, never by one alone", () => {
    expect(new Map(Object.entries(CHILDREN)).get("agboss_a2a_messages")).toEqual({
      columns: ["tenantId", "taskId"],
      parent: "agboss_a2a_tasks",
      parentColumns: ["tenantId", "taskId"],
    });
  });
});
