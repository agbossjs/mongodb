/**
 * `holdsDataOf` (agbossjs/agboss#1689) as the server is asked, on a recording fake: one `findOne` per collection the erasure acts
 * on, by the tenant and the tree's root and executions — and the thread only when it is asked.
 */
import { describe, expect, it } from "vitest";
import { ROOT_EXECUTION_QUEUE_DATA_MAP } from "../../src/stores/erasure/data-maps-queue.js";
import { holdsDataByMap } from "../../src/stores/erasure/holds-data.js";

function recording(found: object | null) {
  const log: unknown[][] = [];
  const db = {
    collection: (name: string) => ({
      findOne: (...args: unknown[]) => {
        log.push([name, ...args]);
        return Promise.resolve(found);
      },
    }),
  } as never;
  return { db, log };
}

const TREE = { tenantId: "default", rootExecutionId: "root-1", executionIds: ["child-1"] };

describe("holdsDataByMap on the root queue", () => {
  it("asks for a row of the tenant whose root or execution key is the tree's, projecting only the id", async () => {
    const { db, log } = recording(null);

    expect(await holdsDataByMap(db, ROOT_EXECUTION_QUEUE_DATA_MAP, TREE)).toBe(false);

    expect(log).toStrictEqual([
      [
        "agboss_root_execution_queue",
        {
          tenantId: "default",
          $or: [{ executionId: "root-1" }, { executionId: { $in: ["root-1", "child-1"] } }],
        },
        { projection: { _id: 1 } },
      ],
    ]);
  });

  it("asked with a thread, a row of that thread is the tree's data too", async () => {
    const { db, log } = recording({ _id: "x" });

    expect(
      await holdsDataByMap(db, ROOT_EXECUTION_QUEUE_DATA_MAP, { ...TREE, threadId: "thread-1" }),
    ).toBe(true);

    expect(JSON.stringify(log[0]?.[1])).toContain('{"threadId":"thread-1"}');
  });
});
