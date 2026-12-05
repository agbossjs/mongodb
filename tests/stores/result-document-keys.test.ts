import { effectKeyForTesting } from "@agboss/core/testing/contracts";
import { describe, expect, it } from "vitest";
import { resultDocumentOf } from "../../src/stores/fenced-effects/result-documents.js";

/**
 * agbossjs/agboss#1471: a stored result carries the key's tenant and tree, and the owner and thread when the key
 * names them — the fields an erasure of an owner or a thread selects it by (values by hand, no server).
 */
const NOW = new Date("2026-01-05T09:00:00.000Z");
const key = (extra: { ownerId?: string; threadId?: string; rootExecutionId?: string }) =>
  effectKeyForTesting({
    scopeKey: "default:lease",
    tenantId: "default",
    leaseExecutionId: "lease",
    token: 1,
    idempotencyKey: "k",
    name: "n",
    ...extra,
  });

describe("the fields an erasure selects a stored result by", () => {
  it("names the tenant, the key's tree, the owner and the thread", () => {
    expect(
      resultDocumentOf(key({ ownerId: "o", threadId: "t", rootExecutionId: "root" }), "{}", NOW),
    ).toMatchObject({ tenantId: "default", rootExecutionId: "root", ownerId: "o", threadId: "t" });
  });

  it("a key with no root names its lease's tree, and no owner or thread is no field", () => {
    const document = resultDocumentOf(key({}), "{}", NOW);
    expect(document).toMatchObject({ tenantId: "default", rootExecutionId: "lease" });
    expect(document).not.toHaveProperty("ownerId");
    expect(document).not.toHaveProperty("threadId");
  });
});
