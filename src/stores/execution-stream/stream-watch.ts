import type { Clock, ExecutionStreamWatch, Logger } from "@agboss/core";
import { LogLevel } from "@agboss/core";
import type { Document } from "mongodb";
import { z } from "zod";
import { Collections } from "../../connection/collections.js";
import type { MongoConnection } from "../../connection/mongodb-connection.js";
import { MongoQueueWatch } from "../queue-watch.js";

/**
 * The execution streams' wake-up (agbossjs/agboss#1613, `watchTree`): one change stream of this instance on the heads'
 * collection, opened with the first reader and closed with the last, whatever the number of trees watched — a head moves when a
 * batch is appended and goes when an erasure deletes it, and only the id of the document leaves the server. A change wakes the
 * readers of that tree; a stream that was lost and opened again wakes every reader once (a batch may have come meanwhile).
 */

/** The changes of the heads: only the key of the changed document leaves the server. */
const HEAD_CHANGES: Document[] = [
  { $match: { operationType: { $in: ["insert", "update", "replace", "delete"] } } },
  { $project: { documentKey: 1 } },
];

const Changed = z.object({ documentKey: z.object({ _id: z.string() }) });

export class MongoStreamWatches {
  readonly #readers = new Map<string, Set<() => void>>();
  #open: Promise<MongoQueueWatch> | undefined;

  constructor(
    private readonly connection: MongoConnection,
    private readonly clock: Clock,
    private readonly logger: Logger,
  ) {}

  /** Calls `onChanged` whenever the tree `id` (its head's `_id`) changes. Resolves once the stream is open: no change after it is missed. */
  async watch(id: string, onChanged: () => void): Promise<ExecutionStreamWatch> {
    const readers = this.#readers.get(id) ?? new Set<() => void>();
    readers.add(onChanged);
    this.#readers.set(id, readers);
    try {
      this.#open ??= this.#opened();
      await this.#open;
    } catch (error) {
      this.#forget(id, onChanged);
      throw error;
    }
    return { close: () => this.#closed(id, onChanged) };
  }

  #opened(): Promise<MongoQueueWatch> {
    const warn = (message: string): void => {
      this.logger.write({
        level: LogLevel.Warn,
        code: "execution-stream.watch-connection-lost",
        message,
        time: this.clock.now(),
      });
    };
    const opened = MongoQueueWatch.open(
      this.connection,
      this.clock,
      warn,
      (change) => {
        this.#woken(change);
      },
      Collections.ExecutionStreamHeads,
      HEAD_CHANGES,
    );
    // a stream that could not open is tried again by the next reader, not remembered
    opened.catch(() => {
      this.#open = undefined;
    });
    return opened;
  }

  /** The readers of the changed tree; with no change named, every reader (the stream was lost and opened again). */
  #woken(change: Document | undefined): void {
    const parsed = Changed.safeParse(change);
    const woken = parsed.success
      ? [this.#readers.get(parsed.data.documentKey._id)]
      : [...this.#readers.values()];
    for (const readers of woken) for (const wake of [...(readers ?? [])]) wake();
  }

  #forget(id: string, onChanged: () => void): boolean {
    const readers = this.#readers.get(id);
    readers?.delete(onChanged);
    if (readers?.size === 0) this.#readers.delete(id);
    return this.#readers.size === 0;
  }

  async #closed(id: string, onChanged: () => void): Promise<void> {
    if (!this.#forget(id, onChanged)) return;
    const open = this.#open;
    this.#open = undefined;
    await (await open)?.close();
  }
}
