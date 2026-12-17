/**
 * #906 AC1 (completing #890, G8): every error `@agboss/mongodb` exports is made from one options
 * object whose keys are its own properties, with a `cause` that is kept — the core's convention. The
 * test walks the entry's exports: a new error class without a fixture here fails it.
 */
import { AGBossError } from "@agboss/core";
import { describe, expect, it } from "vitest";
import * as entry from "../../src/index.js";

const FIXTURES: Readonly<Record<string, object>> = {
  MongoCollationNotSimpleError: { collections: ["agboss_threads"] },
  MongoDeploymentError: {},
  MongoDriverInternalsError: { driverVersion: "7.9.0", missing: "client.topology (an object)" },
  MongoDurabilityError: { problems: ["w: 1 is not majority"] },
  MongoSchemaIncompatibleError: { found: "baseline_0_1_1", expected: "baseline_0_1_2" },
  MongoLiveLeasesError: { count: 7, holders: ["pod-a", "pod-b"] },
  MongoLedgerMarkMissingError: { malformed: true, recreatedAt: new Date(0) },
  MongoSchemaMissingError: { applied: 1, expected: 4, collections: ["agboss_threads"] },
  MongoSchemaTooNewError: { applied: 5, expected: 4 },
  MongoSettingsError: { message: "the driver's url is empty" },
};

type ErrorClass = abstract new (options: never) => AGBossError;

const classes = Object.entries(entry).flatMap(([name, value]): [string, ErrorClass][] =>
  typeof value === "function" && value.prototype instanceof AGBossError
    ? [[name, value as ErrorClass]]
    : [],
);

/** `new ErrorClass(options)`, however its options are typed. */
const made = (ErrorClass: ErrorClass, options: object): AGBossError => {
  const error: unknown = Reflect.construct(ErrorClass, [options]);
  if (!(error instanceof AGBossError)) throw new TypeError("not an AGBossError");
  return error;
};

describe("#906 AC1: every error takes one options bag with a cause", () => {
  it("AC1: each exported error has a fixture", () => {
    expect(classes.map(([name]) => name).sort()).toEqual(Object.keys(FIXTURES).sort());
  });

  it.each(classes)(
    "AC1: %s — keys are own properties, the cause is kept, the code literal",
    (name, ErrorClass) => {
      const options = FIXTURES[name] ?? {};
      const cause = new Error(`the cause of ${name}`);

      const error = made(ErrorClass, { ...options, cause });

      expect(error.cause).toBe(cause);
      expect(Object.keys(options).filter((key) => !Object.hasOwn(error, key))).toEqual([]);
      expect(error.code).toBe(Reflect.get(ErrorClass, "code"));
      expect(made(ErrorClass, options)).toBeInstanceOf(AGBossError);
    },
  );
});
