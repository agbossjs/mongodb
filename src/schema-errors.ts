import { AGBossError } from "@agboss/core";

/** What `MongoSchemaIncompatibleError` found: `found`, the baseline the database holds (0.1.1's, `baseline_0_1_1`), and `expected`, this package's. */
export type MongoSchemaIncompatibleErrorOptions = Readonly<{
  found: string;
  expected: string;
  cause?: unknown;
}>;

/**
 * The database holds the schema of another release of this package: it was made from another baseline
 * than the one this package ships (0.1.2 starts from a clean `baseline_0_1_2`, with no migration of the
 * 0.1.1 schema, agbossjs/agboss#1453 decision 24). Nothing was read or written. Use an empty database,
 * or export what you need and recreate it.
 */
export class MongoSchemaIncompatibleError extends AGBossError {
  static override readonly code = "mongodb.schema-incompatible" as const;
  declare readonly code: typeof MongoSchemaIncompatibleError.code;
  override name = "MongoSchemaIncompatibleError";
  /** The name of the baseline the database holds. */
  readonly found: string;
  /** The name of the baseline this package ships. */
  readonly expected: string;

  constructor(options: MongoSchemaIncompatibleErrorOptions) {
    super(
      `the MongoDB schema was created by another release of @agboss/mongodb (its baseline is ${options.found}, this package's is ${options.expected}): there is no migration between releases of the 0.1 series — start on an empty database`,
      { cause: options.cause },
    );
    this.found = options.found;
    this.expected = options.expected;
  }
}
