/**
 * The mutation shards of the connection side of this package: the order of documents, the settings, the CLI, the connection, the
 * migrations, the outcome of a write and the bound around a store's call. Spread into `SHARDS` of `mutation-shards.mjs`,
 * which says what a shard is.
 */
export const CONNECTION_SHARDS = {
  // the order and the numbers of this instance's writes: the commit order of the calls on one
  // key (agbossjs/agboss#527) and the counter behind every `seq` (#661, #682)
  ordering: {
    mutate: ["src/stores/{local-order,sequence}.ts"],
    tests: ["tests/stores/{local-order,sequence}*.test.ts", "tests/stores/fence-keys.test.ts"],
  },
  // the settings of a settings object and of the driver's resolved ones (agbossjs/agboss#789, #1029,
  // #1129, #1324): the URL's database, the liveness bound, every field named when it is wrong
  settings: {
    mutate: ["src/connection/settings.ts"],
    tests: ["tests/connection/{settings*,watch-liveness-*}.test.ts"],
  },
  // the `agboss-mongodb` command (agbossjs/agboss#891): its arguments, its exit codes, and the
  // passwords it never prints
  cli: { mutate: ["src/cli.ts"], tests: ["tests/cli/*.test.ts"] },
  // the connection's assembly (agbossjs/agboss#891, #1017, #1104): its client and its checks, the
  // transaction and the commit it reads, the start that is retried after a failure, the stop
  connection: {
    // one mutant at a time: most of the mutants are static (each runs every covering test with the environment reloaded), and
    // with two or three at once on CI's runners a few of them ended as Timeouts of the clock, a different few each run (agbossjs/mongodb#103)
    concurrency: 1,
    mutate: ["src/connection/mongodb-connection.ts"],
    tests: [
      "tests/connection/{mongodb-connection*,watch-liveness-*,driver-internals}.test.ts",
      "tests/integration/{mongodb-connection.integration,retries,migrate-on-start-leases}.test.ts",
    ],
  },
  // the schema and its migrations: its collections, indexes and validators, its version, the
  // migration to it, and the live-lease guard of a migration (agbossjs/agboss#1104, #1260)
  migrations: {
    // a migration per case: the hooks (a database made and migrated again) dominate the net time
    mutate: [
      "src/connection/migrate.ts",
      "src/connection/schema.ts",
      "src/connection/schema-indexes.ts",
      "src/connection/schema-version.ts",
      "src/connection/collections.ts",
      "src/connection/live-leases.ts",
      "src/connection/schema-report.ts",
    ],
    tests: [
      "tests/integration/{schema,schema-edges,schema-version,schema-version-edges,schema-report.integration,live-leases,migrate-on-start-leases}.test.ts",
      "tests/connection/schema-*.test.ts",
      "tests/cli/*.test.ts",
    ],
  },
  // the outcome of a write whose answer was lost (agbossjs/agboss#1017, mongodb#76, #82): a
  // whitelist, "not applied" only where the server's reply proves it, else StoreError.OutcomeUnknown
  outcome: {
    mutate: ["src/connection/{classified-db,outcome}.ts"],
    tests: [
      "tests/connection/{outcome,outcome-bulk,classified-db}.test.ts",
      "tests/stores/write-outcome-*.test.ts",
    ],
  },
  // every store call bounded and read (agbossjs/agboss#928, #1064): the start checks (durable
  // writes, a replica set), the concerns, the transaction, the bounded close, the liveness ping,
  // and the stored texts read back
  "store-bound": {
    // one mutant at a time, as `connection`
    concurrency: 1,
    mutate: [
      "src/connection/{close-bounded,concerns,deployment,heartbeat,transaction}.ts",
      "src/stores/{unreadable,framework-json}.ts",
    ],
    tests: [
      "tests/connection/*.test.ts",
      "tests/integration/{mongodb-connection.integration,retries}.test.ts",
      "tests/stores/stored-not-json*.test.ts",
    ],
    // the migrations shard's (they make and migrate a database per case) and the outcome shard's
    exclude: [
      "tests/connection/schema-*.test.ts",
      "tests/connection/{outcome,outcome-bulk,classified-db}.test.ts",
    ],
  },
};
