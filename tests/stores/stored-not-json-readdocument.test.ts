/**
 * agbossjs/agboss#1230 on documents by hand (no server): a stored document read with its schema — a document of the wrong
 * shape is `StoreError.UnreadableRecord` naming what was read and the ids the document's own columns give, never a value.
 */
import { StoreError } from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { readDocument } from "../../src/stores/unreadable.js";

const Schema = z.object({ record: z.string(), executionId: z.string().optional() });
const refused = (row: unknown, idColumns?: Record<string, string>): unknown => {
  try {
    readDocument("a stored thing", row, Schema, idColumns);
  } catch (error) {
    return error;
  }
  return undefined;
};

describe("a stored document read with its schema", () => {
  it("is what the schema parses when it fits", () => {
    expect(readDocument("a stored thing", { record: "x", extra: 1 }, Schema)).toStrictEqual({
      record: "x",
    });
  });

  it("is refused as unreadable, naming what it is and the id its own column gives", () => {
    const error = refused({ record: 5, executionId: "run-9" }, { executionId: "executionId" });

    expect(error).toBeInstanceOf(StoreError.UnreadableRecord);
    expect(String(error)).toContain("a stored thing");
    expect(String(error)).toContain("run-9");
  });

  it("names no id that is no text, and none for a column it lacks", () => {
    const number = refused({ record: 5, executionId: 77 }, { executionId: "executionId" });
    const missing = refused({ record: 5 }, { executionId: "executionId" });

    for (const error of [number, missing]) {
      expect(error).toBeInstanceOf(StoreError.UnreadableRecord);
      expect(String(error)).not.toContain("77");
    }
    expect(refused({ record: 5 })).toBeInstanceOf(StoreError.UnreadableRecord);
  });

  it("is refused, naming nothing of its own, for a value that is no document at all", () => {
    for (const value of [null, 5, "text", undefined]) {
      const error = refused(value, { executionId: "executionId" });
      expect(error).toBeInstanceOf(StoreError.UnreadableRecord);
      expect(String(error)).toContain("a stored thing");
    }
  });

  it("reads a column that holds an id even when it is the second of two", () => {
    const error = refused(
      { record: 5, executionId: "run-9", other: "o-1" },
      { first: "other", executionId: "executionId" },
    );

    expect(String(error)).toContain("run-9");
    expect(String(error)).toContain("o-1");
  });
});
