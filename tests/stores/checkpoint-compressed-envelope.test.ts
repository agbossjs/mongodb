import { emptyCheckpoint } from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import { MongoCheckpointSaver } from "../../src/index.js";
import { testDatabase } from "../support/database.js";
import { connectionTo } from "../support/stores.js";

/**
 * agbossjs/agboss#1661: the core compresses a channel value and a pending write above the saver, into the stored value
 * `{ "$agboss-compressed": 1, d: "agboss:cmp:v1:<codec>:<bytes>:<base64url>" }`. The saver keeps a value as the bytes of its
 * serialisation (BinData), so a key that starts with `$` and the envelope's text come back exactly as written — never read by
 * the server as an operator.
 */
const database = testDatabase();

const ENVELOPE = {
  "$agboss-compressed": 1,
  d: "agboss:cmp:v1:gzip:4096:H4sIAAAAAAAAA-vJyAeCcgBiF9ibBAAAAA",
};

describe("a compressed value's envelope through MongoCheckpointSaver", () => {
  it("a channel value and a pending write that are envelopes read back as they were written", async () => {
    const saver = new MongoCheckpointSaver(connectionTo(database.url()));
    const config = { configurable: { thread_id: "thread-1661", checkpoint_ns: "" } };
    const checkpoint = {
      ...emptyCheckpoint(),
      id: "1ef-1661",
      channel_values: { messages: ENVELOPE },
      channel_versions: { messages: 1 },
    };

    const saved = await saver.put(
      config,
      checkpoint,
      { source: "loop", step: 1, parents: {} },
      {
        messages: 1,
      },
    );
    await saver.putWrites(saved, [["messages", ENVELOPE]], "task-1");
    const tuple = await saver.getTuple(saved);

    expect(tuple?.checkpoint.channel_values).toStrictEqual({ messages: ENVELOPE });
    expect(tuple?.pendingWrites).toStrictEqual([["task-1", "messages", ENVELOPE]]);
  });
});
