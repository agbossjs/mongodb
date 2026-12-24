/**
 * The root queue's filters and documents (agbossjs/agboss#1614, #1465 R11, #1689) as the server is sent them, and a root's
 * round trip through its document — no server needed for the shapes.
 */
import { ExecutionRecordStatus, type QueuedRootExecution } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { isPassedOver } from "../../src/stores/root-queue/root-queue-claim.js";
import { documentOf, rootOf } from "../../src/stores/root-queue/root-queue-documents.js";
import {
  behindFilter,
  eligibleFilter,
  unreadFilter,
} from "../../src/stores/root-queue/root-queue-filters.js";

const AT = new Date("2026-01-05T09:00:00.000Z");
const ROOT: QueuedRootExecution = {
  tenantId: "default",
  executionId: "root-1",
  threadId: "thread-1",
  workflow: "w",
  start: "s",
  status: ExecutionRecordStatus.Queued,
  payload: "{}",
  tenantWeight: 1,
  queuedAt: AT,
};
const CODECS = { known: ["gzip"], giveUpBefore: new Date("2026-01-05T08:00:00.000Z") };

describe("eligibleFilter", () => {
  it("with no eligibility only an unpinned row is claimed", () => {
    expect(eligibleFilter(undefined)).toStrictEqual({ targetBuildId: null });
  });

  it("a pin is its build's alone, an unstamped row is as before, a stamped one is within rank and among the pairs", () => {
    const filter = eligibleFilter({
      selfBuildId: "build-2",
      buildSequence: 7,
      entries: [{ snapshotHash: "hash-a", entryKey: "w:s" }],
    });

    expect(filter).toStrictEqual({
      $and: [
        { $or: [{ targetBuildId: null }, { targetBuildId: "build-2" }] },
        {
          $or: [
            { snapshotHash: null },
            { buildSequence: { $lte: 7 }, $or: [{ snapshotHash: "hash-a", entryKey: "w:s" }] },
          ],
        },
      ],
    });
  });

  it("a claimer with no compatible pair takes no stamped row: the empty list is a match of nothing, not an `$or` of none", () => {
    const filter = eligibleFilter({ buildSequence: 1, entries: [] });

    expect(JSON.stringify(filter)).toContain('"$or":[{"_id":{"$in":[]}}]');
  });
});

describe("the unread rows of a claim with codecs", () => {
  it("an unread row names a codec the claimer does not know and was queued within the wait", () => {
    expect(unreadFilter(CODECS)).toStrictEqual({
      payloadCodec: { $type: "string", $nin: ["gzip"] },
      queuedAt: { $gte: CODECS.giveUpBefore },
    });
  });

  it("the rows behind a head are the later ones of its thread, ties by execution id", () => {
    const head = { tenantId: "default", threadId: "thread-1", queuedAt: AT, executionId: "b" };

    expect(behindFilter(head)).toStrictEqual({
      tenantId: "default",
      threadId: "thread-1",
      $or: [{ queuedAt: { $gt: AT } }, { queuedAt: AT, executionId: { $gt: "b" } }],
    });
  });

  it.each([
    ["an unread row", { payloadCodec: "zstd", executionId: "b" }, true],
    ["a row of a known codec before the head", { payloadCodec: "gzip", executionId: "a" }, false],
    [
      "a row of a known codec after the head, same time",
      { payloadCodec: "gzip", executionId: "c" },
      true,
    ],
    ["an uncompressed row after the head", { payloadCodec: null, executionId: "c" }, true],
  ])("%s", (_name, fields, expected) => {
    const head = documentOf({ ...ROOT, executionId: "b", payloadCodec: "zstd" });
    const heads = new Map([[JSON.stringify(["default", "thread-1"]), head]]);
    const row = { ...documentOf(ROOT), ...fields };

    expect(isPassedOver(row, heads, CODECS)).toBe(expected);
  });
});

describe("a root's document", () => {
  it("a root with a business key that never runs out reads back with a `null` expiry; one without a key has none", () => {
    const keyed = rootOf(
      documentOf({
        ...ROOT,
        idempotencyKeyDigest: "digest",
        fingerprint: "print",
        idempotencyExpiresAt: null,
      }),
    );
    const plain = rootOf(documentOf(ROOT));

    expect(keyed.idempotencyExpiresAt).toBeNull();
    expect(plain.idempotencyExpiresAt).toBeUndefined();
    expect(plain.erased).toBeUndefined();
  });

  it("every optional field absent in the root is `null` in the document and absent again when read", () => {
    const document = documentOf(ROOT);

    expect(document.ownerId).toBeNull();
    expect(document.entryKey).toBe("w:s");
    expect(document._id).toBe(JSON.stringify(["default", "root-1"]));
    expect(rootOf(document)).toMatchObject({ ...ROOT, ownerId: undefined, instanceId: undefined });
  });
});
