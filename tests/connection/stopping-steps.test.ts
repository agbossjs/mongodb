/**
 * agbossjs/agboss#1628, ADR-0044 — when a migration looks at the live leases: only with a step pending that is not online-safe. An
 * online-safe one is applied beside the running instances. The steps of 0.1.4 need a stop: a 0.1.3 build knows neither collection.
 */
import { MigrationSafety } from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import { isStopping, MIGRATIONS, SCHEMA_VERSION } from "../../src/connection/schema-version.js";

const step = (version: number, safety: MigrationSafety) => ({
  ...{ version, safety },
  name: `step_${String(version)}`,
  minReaderVersion: version,
});

const STEPS = [
  step(1, MigrationSafety.StopRequired),
  step(2, MigrationSafety.OnlineSafe),
  step(3, MigrationSafety.StopRequired),
  step(4, MigrationSafety.OnlineSafe),
];

describe("a pending step that needs a stop", () => {
  it.each([
    ["a database never migrated has no instance to stop", undefined, false],
    ["the baseline is pending", 0, true],
    ["one that needs a stop is behind an online-safe one", 1, true],
    ["only an online-safe one is pending", 3, false],
    ["none is pending", 4, false],
  ])("%s", (_, from, expected) => {
    expect(isStopping(from, STEPS)).toBe(expected);
  });

  it("from the schema of 0.1.3 the package needs a stop, from its own none", () => {
    expect(isStopping(2)).toBe(true);
    expect(isStopping(SCHEMA_VERSION)).toBe(false);
    expect(MIGRATIONS.filter((one) => one.version > 2).map((one) => one.safety)).not.toContain(
      MigrationSafety.OnlineSafe,
    );
  });

  it("a step that needs a stop is read by no older build", () => {
    for (const one of MIGRATIONS)
      if (one.safety === MigrationSafety.StopRequired)
        expect(one.minReaderVersion, one.name).toBe(one.version);
  });
});
