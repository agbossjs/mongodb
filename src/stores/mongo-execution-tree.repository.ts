import {
  ExecutionTreeRepository,
  Injectable,
  type ExecutionTree,
  type ExecutionTreeValue,
} from "@agboss/core";
import type { Collection } from "mongodb";
import { z } from "zod";
import { Collections } from "../connection/collections.js";
import { MongoConnection } from "../connection/mongodb-connection.js";
import { DUPLICATE_KEY, hasCode, idOf } from "./keys.js";
import { parsedAs, readDocument } from "./unreadable.js";
import type { DataMap } from "@agboss/core";
import { EXECUTION_TREE_DATA_MAP } from "./erasure/data-maps-trees.js";
import { erasingBy } from "./erasure/erase-by-map.js";
import { assertNotErased } from "./erasure/erasure-guard.js";

/** A stored value as JSON gives it back: what `saveIfAbsentInTree` wrote. */
const TreeValue: z.ZodType<ExecutionTreeValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(TreeValue),
    z.record(z.string(), TreeValue),
  ]),
);

/** One key of a tree: its value as JSON text (a key of an object may hold anything, U+0000 too). */
interface TreeKeyDocument {
  _id: string;
  tenantId: string;
  rootExecutionId: string;
  value: string;
}

const Stored = z.object({ value: z.string() });

/**
 * `ExecutionTreeRepository` on MongoDB (#265, agbossjs/agboss#527): one document per key of a tree,
 * `_id` its tenant, root and key. `saveIfAbsentInTree` is one upsert with `$setOnInsert`, so of two
 * instances saving one key exactly one inserts it (`true`); the other finds it (`false`).
 */
@Injectable({ deps: [MongoConnection], effect: "writes-db" })
export class MongoExecutionTreeRepository extends ExecutionTreeRepository {
  /** What this store keeps and what an erasure does to it (agbossjs/agboss#1470). */
  static readonly dataMap: DataMap = EXECUTION_TREE_DATA_MAP;

  /** Executes the data map's erasure for the scope (agbossjs/agboss#1471). */
  readonly eraseData = erasingBy(() => this.connection, EXECUTION_TREE_DATA_MAP);

  constructor(private readonly connection: MongoConnection) {
    super();
  }

  get #keys(): Collection<TreeKeyDocument> {
    return this.connection.db.collection<TreeKeyDocument>(Collections.ExecutionTreeKeys);
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  async saveIfAbsentInTree(
    tree: ExecutionTree,
    key: string,
    value: ExecutionTreeValue,
  ): Promise<boolean> {
    const { tenantId, rootExecutionId } = tree;
    const _id = idOf(tenantId, rootExecutionId, key);
    try {
      // the erased check and the write are one transaction (#1471, D25): an erased tree takes no key
      return await this.connection.inTransaction(async ({ db, session }) => {
        await assertNotErased(db, session, tree, "executionTree.saveIfAbsent");
        const saved = await this.#keys.updateOne(
          { _id },
          { $setOnInsert: { _id, tenantId, rootExecutionId, value: JSON.stringify(value) } },
          { upsert: true, session },
        );
        return saved.upsertedCount === 1;
      });
    } catch (error) {
      // another instance saved the key at the same time: it is the one kept
      if (hasCode(error, DUPLICATE_KEY)) return false;
      throw error;
    }
  }

  async findByIdInTree(tree: ExecutionTree, key: string): Promise<ExecutionTreeValue | undefined> {
    const found = await this.#keys.findOne({ _id: idOf(tree.tenantId, tree.rootExecutionId, key) });
    return found === null
      ? undefined
      : parsedAs(
          "execution tree value",
          readDocument("execution tree value", found, Stored, {}).value,
          { key },
          TreeValue,
        );
  }

  async deleteAllInTree(tree: ExecutionTree): Promise<void> {
    await this.#keys.deleteMany({ tenantId: tree.tenantId, rootExecutionId: tree.rootExecutionId });
  }
}
