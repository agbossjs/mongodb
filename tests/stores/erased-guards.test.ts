/**
 * agbossjs/agboss#1471, D25 on a real MongoDB (pending until the Docker stage): an erased tree opens no pause and
 * takes no checkpoint or checkpoint write — the refusal is in the write's own transaction, nothing is written.
 */
import { ExecutionError, StoreClock, StoreTimeSource } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { emptyCheckpoint } from "@langchain/langgraph-checkpoint";
import { beforeEach, describe, expect, it } from "vitest";
import {
  Collections,
  MongoCheckpointSaver,
  MongoExecutionLeaseRepository,
  MongoPausedExecutionRepository,
} from "../../src/index.js";
import { HandClock } from "../contracts/lease-races.js";
import { instanceConnection } from "../contracts/mongodb-store.js";
import { TestApplicationContext } from "../support/application-context.js";
import { emptyAll, testDatabase } from "../support/database.js";
import { pauseOf } from "../support/pauses.js";

const database = testDatabase();
beforeEach(() => emptyAll(database.url()));

async function world() {
  const connection = await instanceConnection(database, "instance-1");
  const leases = new MongoExecutionLeaseRepository(
    connection,
    new StoreClock(StoreTimeSource.Test, new HandClock()),
    new TestApplicationContext("instance-1"),
  );
  return {
    connection,
    leases,
    pauses: new MongoPausedExecutionRepository(connection, new VirtualClock()),
    checkpoints: new MongoCheckpointSaver(connection),
  };
}

const config = (root: string, checkpointId?: string) => ({
  configurable: {
    thread_id: root,
    tenant_id: "default",
    checkpoint_ns: "",
    ...(checkpointId === undefined ? {} : { checkpoint_id: checkpointId }),
  },
});

describe("an erased tree refuses a pause and a checkpoint inside the write", () => {
  it("a pause of the tree is refused and not stored; a live tree's is stored", async () => {
    const { leases, pauses, connection } = await world();
    await leases.markErased({
      tenantId: "default",
      rootExecutionId: "run-1",
      threadId: "thread-1",
    });

    await expect(pauses.findOrCreateByStepKey(pauseOf("p"))).rejects.toBeInstanceOf(
      ExecutionError.Erased,
    );
    expect(await connection.db.collection(Collections.Pauses).countDocuments()).toBe(0);
    const live = { ...pauseOf("q"), rootExecutionId: "run-2", stepKey: "run-2:q:1" };
    expect((await pauses.findOrCreateByStepKey(live)).pauseId).toBe("q");
  });

  it("put and putWrites of the tree are refused and write nothing", async () => {
    const { leases, checkpoints, connection } = await world();
    await leases.markErased({ tenantId: "default", rootExecutionId: "gone", threadId: "gone" });
    const checkpoint = { ...emptyCheckpoint(), id: "c1" };

    const put = checkpoints.put(
      config("gone"),
      checkpoint,
      { source: "loop", step: 0, parents: {} },
      {},
    );
    await expect(put).rejects.toBeInstanceOf(ExecutionError.Erased);
    await expect(put).rejects.toMatchObject({
      ...{ scopeKey: "putCheckpoint", effect: "putCheckpoint" },
      ...{ tenantId: "default", rootExecutionId: "gone" },
    });
    const writes = checkpoints.putWrites(config("gone", "c1"), [["channel", 1]], "task");
    await expect(writes).rejects.toBeInstanceOf(ExecutionError.Erased);
    await expect(writes).rejects.toMatchObject({
      ...{ scopeKey: "putCheckpointWrites", effect: "putCheckpointWrites" },
      ...{ tenantId: "default", rootExecutionId: "gone" },
    });
    expect(await connection.db.collection(Collections.Checkpoints).countDocuments()).toBe(0);
    expect(await connection.db.collection(Collections.CheckpointWrites).countDocuments()).toBe(0);
  });
});
