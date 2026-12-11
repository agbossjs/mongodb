/**
 * agbossjs/agboss#1471 on a recording fake (no server): the actor rewrite table's commands — the lookup under any key of the
 * ring, the upsert that keeps a given pseudonym and only raises the organisation's flag, the closed refusal of a table this
 * instance cannot read, and the end of a tenant's unfinished actor jobs.
 */
import { ActorKeyMismatchError, ErasureKind, ErasureStatus } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { Collections } from "../../src/index.js";
import {
  assertReadable,
  endedActorJobs,
  recordedRewrite,
  rewriteById,
} from "../../src/stores/erasure/erasure-actors.js";
import { idOf } from "../../src/stores/keys.js";
import { recordingDb, SESSION } from "../support/recording-db.js";

const record = (lookupHash: string, extra: Record<string, unknown> = {}) => ({
  ...{ lookupHash, pseudonym: `p-${lookupHash}`, anonymiseOrgId: false, keyChecks: ["k1", "k2"] },
  ...extra,
});

describe("the rewrite of an actor", () => {
  it("is looked up by the tenant and any hash of the ring, and read back as the core's record", async () => {
    const world = recordingDb({
      [`${Collections.ActorRewrites}.findOne`]: [{ ...record("h1"), _id: "x", tenantId: "t" }],
    });

    expect(await rewriteById(world.db as never, "t", ["h1", "h2"])).toStrictEqual(record("h1"));

    expect(world.of(Collections.ActorRewrites, "findOne")[0]?.args).toStrictEqual([
      { tenantId: "t", lookupHash: { $in: ["h1", "h2"] } },
    ]);
  });

  it("is none for a tenant that holds none", async () => {
    const world = recordingDb();

    expect(await rewriteById(world.db as never, "t", ["h1"])).toBeUndefined();
  });

  it("is a document that cannot be read, never half-read", async () => {
    const world = recordingDb({
      [`${Collections.ActorRewrites}.findOne`]: [{ lookupHash: "h1" }],
    });

    await expect(rewriteById(world.db as never, "t", ["h1"])).rejects.toThrow();
  });
});

describe("recording the rewrites a writer holds", () => {
  it("is one upsert per key in the session: the pseudonym kept once given, the flag only raised, the checks the writer's", async () => {
    const world = recordingDb();

    await recordedRewrite(world.db as never, SESSION as never, "t", [
      record("h1", { anonymiseOrgId: true }),
      record("h2"),
    ]);

    const writes = world.of(Collections.ActorRewrites, "updateOne");
    expect(writes.map((call) => call.args[0])).toStrictEqual([
      { _id: idOf("t", "h1") },
      { _id: idOf("t", "h2") },
    ]);
    expect(writes[0]?.args).toStrictEqual([
      { _id: idOf("t", "h1") },
      [
        {
          $set: {
            tenantId: { $literal: "t" },
            lookupHash: { $literal: "h1" },
            pseudonym: { $ifNull: ["$pseudonym", { $literal: "p-h1" }] },
            anonymiseOrgId: { $or: [{ $ifNull: ["$anonymiseOrgId", false] }, true] },
            keyChecks: { $literal: ["k1", "k2"] },
          },
        },
      ],
      { upsert: true, session: SESSION },
    ]);
    expect(
      (writes[1]?.args[1] as { $set: { anonymiseOrgId: unknown } }[])[0]?.$set.anonymiseOrgId,
    ).toStrictEqual({ $or: [{ $ifNull: ["$anonymiseOrgId", false] }, false] });
  });

  it("writes nothing for none", async () => {
    const world = recordingDb();

    await recordedRewrite(world.db as never, SESSION as never, "t", []);

    expect(world.calls).toStrictEqual([]);
  });
});

describe("a table this instance can read", () => {
  it("asks for a rewrite none of whose checks the caller holds, in the session, and passes when there is none", async () => {
    const world = recordingDb();

    await expect(
      assertReadable(world.db as never, SESSION as never, "t", ["k1", "k2"]),
    ).resolves.toBeUndefined();

    expect(world.of(Collections.ActorRewrites, "findOne")[0]?.args).toStrictEqual([
      { tenantId: "t", keyChecks: { $nin: ["k1", "k2"] } },
      { session: SESSION, projection: { _id: 1 } },
    ]);
  });

  it("is refused closed when such a rewrite is there", async () => {
    const world = recordingDb({ [`${Collections.ActorRewrites}.findOne`]: [{ _id: "x" }] });

    await expect(
      assertReadable(world.db as never, SESSION as never, "t", ["k1"]),
    ).rejects.toBeInstanceOf(ActorKeyMismatchError);
  });
});

describe("a tenant's erasure and its actor jobs", () => {
  it("ends the unfinished ones in the session, their sealed ids gone, and raises their epoch", async () => {
    const world = recordingDb();

    await endedActorJobs(world.db as never, SESSION as never, "t");

    expect(world.of(Collections.ErasureJobs, "updateMany")[0]?.args).toStrictEqual([
      {
        tenantId: "t",
        kind: ErasureKind.Actor,
        status: { $nin: [ErasureStatus.Completed, ErasureStatus.Cancelled] },
      },
      {
        $set: { status: ErasureStatus.Completed, leaseUntil: 0, sealedActorId: null },
        $inc: { epoch: 1 },
      },
      { session: SESSION },
    ]);
  });
});
