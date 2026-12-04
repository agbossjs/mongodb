/**
 * agbossjs/mongodb#55: 0.1.2 starts from a clean `baseline_0_1_2`. A database another release made
 * (the version document of 0.1.1 names no baseline, or `baseline_0_1_1`) is refused with the typed
 * error before anything is read or written; one this package made, or one never migrated, passes.
 * The version document is read through a fake of the one collection: no server is needed.
 */
import type { Db } from "mongodb";
import { describe, expect, it } from "vitest";
import { MongoSchemaIncompatibleError } from "../../src/index.js";
import { assertSameBaseline, BASELINE } from "../../src/connection/schema-version.js";

/** A database whose version document is `document` (null: never migrated); `reads` collects what was read. */
const dbWith = (document: unknown, reads: unknown[] = []): Db =>
  ({
    collection: (name: string) => ({
      findOne: (filter: unknown) => {
        reads.push([name, filter]);
        return Promise.resolve(document);
      },
    }),
  }) as unknown as Db;

describe("agbossjs/mongodb#55: the baseline of the schema", () => {
  it("is named baseline_0_1_2", () => {
    expect(BASELINE).toBe("baseline_0_1_2");
  });

  it("passes a database never migrated, and one this package made", async () => {
    await expect(assertSameBaseline(dbWith(null))).resolves.toBeUndefined();
    await expect(
      assertSameBaseline(dbWith({ _id: "agboss", version: 1, baseline: BASELINE })),
    ).resolves.toBeUndefined();
  });

  it("reads the version document of agboss_schema only", async () => {
    const reads: unknown[] = [];
    await assertSameBaseline(dbWith(null, reads));
    expect(reads).toEqual([["agboss_schema", { _id: "agboss" }]]);
  });

  it("refuses the 0.1.1 database, whose version document names no baseline", async () => {
    const error: unknown = await assertSameBaseline(dbWith({ _id: "agboss", version: 1 })).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(MongoSchemaIncompatibleError);
    expect(error).toMatchObject({
      code: "mongodb.schema-incompatible",
      found: "baseline_0_1_1",
      expected: "baseline_0_1_2",
    });
  });

  it("refuses a database of any other baseline, naming it and never the data", async () => {
    await expect(
      assertSameBaseline(dbWith({ _id: "agboss", version: 1, baseline: "baseline_9" })),
    ).rejects.toMatchObject({ found: "baseline_9", expected: BASELINE });
  });
});
