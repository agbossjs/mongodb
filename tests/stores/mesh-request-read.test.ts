/**
 * The mesh request store's read of a stored request (a fake collection, no server): a document that is not one is unreadable,
 * naming the request and the peer and idempotency key its own columns give — never a value.
 */
import { describe, expect, it } from "vitest";
import { MongoMeshRequestRepository } from "../../src/index.js";

const meshOn = (found: unknown) =>
  new MongoMeshRequestRepository({
    db: { collection: () => ({ findOne: () => Promise.resolve(found) }) } as never,
  } as never);
const KEY = { tenantId: "acme", peer: "p-1", idempotencyKey: "k-1" };

describe("a stored mesh request that cannot be read", () => {
  it("is refused as unreadable, naming the request, its peer and its idempotency key", async () => {
    const read = meshOn({ peer: "p-1", idempotencyKey: "k-1", tenantId: 5 }).findByKey(KEY);

    await expect(read).rejects.toMatchObject({ code: "store.unreadable-record" });
    await expect(read).rejects.toThrow(/mesh request/u);
    await expect(read).rejects.toThrow(/p-1/u);
    await expect(read).rejects.toThrow(/k-1/u);
  });

  it("is none for a request that is not there", async () => {
    expect(await meshOn(null).findByKey(KEY)).toBeUndefined();
  });
});
