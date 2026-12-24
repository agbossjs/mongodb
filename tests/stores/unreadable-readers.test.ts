import {
  ExecutionAuditEventKind,
  HandOverReason,
  HandOverSite,
  LeaseTakeoverReason,
} from "@agboss/core";
import { StoreError } from "@agboss/core/stores";
import { effectKeyForTesting } from "@agboss/core/testing/contracts";
import { describe, expect, it } from "vitest";
import { auditEventOf } from "../../src/stores/audit-log/audit-event-documents.js";
import { replayOf } from "../../src/stores/fenced-effects/result-documents.js";
import { historyRecordOf } from "../../src/stores/history/history-documents.js";
import { pauseOfDocument } from "../../src/stores/paused/pause-documents.js";
import { messageOf, taskOf } from "../../src/stores/a2a-tasks/a2a-task-documents.js";
import { directMessageOf } from "../../src/stores/a2a-direct-messages/a2a-direct-message-documents.js";
import { Binary } from "mongodb";

/**
 * agbossjs/agboss#1230 on documents by hand (no server): a stored value of the wrong type (a BSON Binary, a number or an object
 * where a text belongs, JSON that is not an object, a text nested too deep) is `StoreError.UnreadableRecord` — never a raw
 * `ZodError`, `TypeError` or `RangeError` — and the error names no value (a planted secret never appears in it).
 */
const SECRET = "secret-planted-in-the-document";
const DEEP = "[".repeat(100_000) + "]".repeat(100_000);

const key = effectKeyForTesting({
  scopeKey: "default:lease",
  tenantId: "default",
  leaseExecutionId: "lease",
  token: 1,
  idempotencyKey: "k",
  name: "n",
});

/** What a reader throws for `read`: it must be the unreadable-record error, quoting nothing. */
function unreadable(read: () => unknown): void {
  let thrown: unknown;
  try {
    read();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(StoreError.UnreadableRecord);
  expect((thrown as Error).message).not.toContain(SECRET);
}

const binary = new Binary(Buffer.from(SECRET));

describe("a stored value of the wrong type is an unreadable record", () => {
  it.each([
    ["a fenced result as a Binary", () => replayOf(key, { token: 1, result: binary })],
    ["a fenced result as a number", () => replayOf(key, { token: 1, result: 42 })],
    ["a history record as an object", () => historyRecordOf({ record: { secret: SECRET } })],
    ["an audit event as a number", () => auditEventOf({ record: 42 })],
    ["an audit event that is JSON null", () => auditEventOf({ record: "null" })],
    [
      "a pause record that is JSON null",
      () => pauseOfDocument({ status: "pending", isSent: false, record: "null", closing: null }),
    ],
    [
      "a pause record that is a number",
      () => pauseOfDocument({ status: "pending", isSent: false, record: "42", closing: null }),
    ],
    [
      "a pause record nested too deep",
      () => pauseOfDocument({ status: "pending", isSent: false, record: DEEP, closing: null }),
    ],
    ["an a2a task status that is JSON null", () => taskOf({ taskId: "t", status: "null" })],
    ["an a2a message that is no document", () => messageOf(null)],
    ["a direct message that is no document", () => directMessageOf(binary)],
  ])("%s", (_name, read) => {
    unreadable(read);
  });
});

describe("agbossjs/agboss#1611: the traceparent of an audit event", () => {
  const TRACEPARENT = `00-${"a1".repeat(16)}-${"b2".repeat(8)}-01`;
  const base = {
    ...{ occurredAt: "2026-01-05T09:00:00.000Z", tenantId: "acme", rootExecutionId: "root" },
    ...{ executionId: "root", scopeKey: "acme:root", token: 1, holderInstanceId: "instance-1" },
  };
  const takeover = {
    ...base,
    kind: ExecutionAuditEventKind.Takeover,
    reason: LeaseTakeoverReason.RemoteChild,
  };
  const handedOver = {
    ...base,
    kind: ExecutionAuditEventKind.HandedOver,
    reason: HandOverReason.ApplicationStopping,
    site: HandOverSite.Compensation,
    step: { nodeId: "charge-action", visitNumber: 2, idempotencyKey: "root:charge:2" },
  };
  const read = (record: object) => auditEventOf({ record: JSON.stringify(record) });

  it("a takeover and a hand-over are read with it, and without one have no such field", () => {
    for (const event of [takeover, handedOver]) {
      expect(read({ ...event, traceparent: TRACEPARENT })).toStrictEqual({
        ...event,
        traceparent: TRACEPARENT,
      });
      expect(read(event)).toStrictEqual(event);
    }
  });

  it.each([
    ["another version", `01-${"a1".repeat(16)}-${"b2".repeat(8)}-01`],
    ["an all-zero trace id", `00-${"0".repeat(32)}-${"b2".repeat(8)}-01`],
    ["an all-zero span id", `00-${"a1".repeat(16)}-${"0".repeat(16)}-01`],
    ["upper case", `00-${"A1".repeat(16)}-${"b2".repeat(8)}-01`],
    ["a longer text", `${TRACEPARENT}-more`],
    ["a number", 42],
  ])("%s is read as absent, never a refusal of the event", (_name, traceparent) => {
    expect(read({ ...takeover, traceparent })).toEqual(takeover);
  });
});
