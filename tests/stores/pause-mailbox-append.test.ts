/**
 * agbossjs/agboss#938, #1471: a notice appended outside a change's transaction (a test's direct write) is guarded and
 * written in a transaction of its own, which ends its session whatever the write does; an append stage that is given
 * no ids of an actor adds none.
 */
import { ExecutionError } from "@agboss/core";
import { PauseNoticeKind } from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import { Collections } from "../../src/index.js";
import { appendNotice, appendStage } from "../../src/stores/paused/pause-mailboxes.js";
import { findOrCreatePause } from "../../src/stores/paused/pause-inserts.js";
import { NINE, pauseOf } from "../support/pauses.js";
import { recordingDb } from "../support/recording-db.js";

const SITE = { tenantId: "default", pauseId: "p" };
const PLANNED = {
  recipient: "listener:audit",
  at: NINE,
  notice: { kind: PauseNoticeKind.Opened, writtenAt: NINE },
};

/** A database with a client that starts one recorded session of its own. */
function withClient(script: Record<string, unknown[]> = {}) {
  const world = recordingDb(script);
  const events: string[] = [];
  const own = {
    withTransaction: (work: () => Promise<unknown>) => {
      events.push("transaction");
      return work();
    },
    endSession: () => {
      events.push("ended");
      return Promise.resolve();
    },
  };
  const db = {
    collection: world.db.collection,
    client: {
      startSession: () => {
        events.push("started");
        return own;
      },
    },
  } as never;
  return { world, events, own, db };
}

describe("a notice appended with no session", () => {
  it("is written in a session of its own, in a transaction, which is ended after", async () => {
    const { world, events, own, db } = withClient();

    await appendNotice(db, undefined, SITE, PLANNED);

    expect(events).toStrictEqual(["started", "transaction", "ended"]);
    const writes = world.of(Collections.PauseNotices, "updateOne");
    expect(writes).toHaveLength(1);
    expect(writes[0]?.args[2]).toMatchObject({ upsert: true, session: own });
  });

  it("ends its session when the write fails, and the failure is the caller's", async () => {
    const failure = new Error("the write failed");
    const { events, db } = withClient({ [`${Collections.PauseNotices}.updateOne`]: [failure] });

    await expect(appendNotice(db, undefined, SITE, PLANNED)).rejects.toBe(failure);

    expect(events).toStrictEqual(["started", "transaction", "ended"]);
  });
});

describe("an append stage", () => {
  it("that is given no ids adds none to the mailbox's", () => {
    const stage = appendStage(SITE, PLANNED) as { $set: { actorIds: unknown } };

    expect(stage.$set.actorIds).toStrictEqual({ $setUnion: [{ $ifNull: ["$actorIds", []] }, []] });
  });
});

describe("a pause opened in an erased tree", () => {
  it("is refused as an erased write of the operation openPause", async () => {
    const world = recordingDb({
      [`${Collections.Sequences}.findOneAndUpdate`]: [{ value: 1 }],
      [`${Collections.TreeFences}.findOne`]: [{ erasedAt: new Date(5) }],
    });

    const refused = findOrCreatePause(world.connection as never, pauseOf("p"));

    await expect(refused).rejects.toBeInstanceOf(ExecutionError.Erased);
    await expect(refused).rejects.toMatchObject({ scopeKey: "openPause", effect: "openPause" });
  });
});
