import type { Document, Filter } from "mongodb";
import type { MongoConnection } from "../../connection/mongodb-connection.js";

/** How a collection hangs on a parent document: its fields, the parent collection and the parent fields they equal. */
export interface ChildLink {
  readonly columns: readonly [string, string];
  readonly parent: string;
  readonly parentColumns: readonly [string, string];
}

/**
 * The collections the scope's keys cannot select (or not every way), reached through the parent document they hang on
 * (D139): a notice of a pause by `(tenantId, pauseId)`, a message of a task by `(tenantId, taskId)` — never by one
 * field alone, a pause id is unique within a tenant, not across.
 */
export const CHILDREN: Readonly<Record<string, ChildLink>> = {
  agboss_pause_notices: {
    columns: ["tenantId", "pauseId"],
    parent: "agboss_pauses",
    parentColumns: ["tenantId", "pauseId"],
  },
  agboss_a2a_messages: {
    columns: ["tenantId", "taskId"],
    parent: "agboss_a2a_tasks",
    parentColumns: ["tenantId", "taskId"],
  },
};

/** The parents one transaction takes with their children. */
const PARENT_BATCH = 200;

/** The `(tenant, id)` pairs of the parents `batch` holds, as the filter of their children. */
const pairsOf = (link: ChildLink, batch: readonly Document[]): Filter<Document> => ({
  $or: batch.map((parent) => ({
    [link.columns[0]]: String(parent[link.parentColumns[0]]),
    [link.columns[1]]: String(parent[link.parentColumns[1]]),
  })),
});

/**
 * Deletes the documents of `parent` that `filter` selects together with their children (D139): per batch, the children
 * by `(tenant, id)` and then the parents, in ONE transaction — a crash leaves no notice or message of a deleted pause
 * or task, and one written by a transition that races it conflicts on the parent and is read again. Returns what each
 * collection lost.
 */
export async function erasedWithChildren(
  connection: MongoConnection,
  parent: string,
  filter: Filter<Document>,
  children: ReadonlyMap<string, ChildLink>,
  erased: Record<string, number>,
): Promise<void> {
  const documents = connection.db.collection(parent);
  const links = [...children.values()];
  const projection = Object.fromEntries(
    links.flatMap((link) => link.parentColumns).map((c) => [c, 1]),
  );
  for (;;) {
    const batch = await documents.find(filter, { projection }).limit(PARENT_BATCH).toArray();
    if (batch.length === 0) return;
    const counts = await connection.inTransaction(async ({ db, session }) => {
      const lost: Record<string, number> = {};
      for (const [name, link] of children)
        lost[name] = (
          await db.collection(name).deleteMany(pairsOf(link, batch), { session })
        ).deletedCount;
      lost[parent] = (
        await db
          .collection(parent)
          .deleteMany({ _id: { $in: batch.map((one) => one._id) } }, { session })
      ).deletedCount;
      return lost;
    });
    for (const [name, count] of Object.entries(counts)) erased[name] = (erased[name] ?? 0) + count;
  }
}
