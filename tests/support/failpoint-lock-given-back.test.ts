/**
 * agbossjs/mongodb#118: a file that holds the fail-point lock gives it back also when its connection refuses to
 * start. Vitest runs a file's `afterAll` hooks one after the other and stops at the first that throws, so a
 * file's own cleanup that throws (a connection its setup never made) skips `holdFailPoints`'s release. In a test
 * process of its own the next file reaps the lock of the dead pid; under Stryker every file runs in a worker
 * thread of one long-lived process, the pid stays alive, and the next mutant's run waited on the lock until
 * Stryker's limit (the store-bound Timeout of `w: ""` in `concerns.ts`). Here a file holding the lock runs in a
 * vitest of its own, as a test runner of Stryker's (`STRYKER_MUTATOR_WORKER`), with a lock folder of its own, on
 * a URL whose `w=1` every `MongoConnection` refuses: after it ends, no lock is left.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { holdFailPoints } from "./failpoint-lock.js";
import { runNode } from "./process.js";
import { REPLICA_SET_URL } from "./server.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const VITEST = join(ROOT, "node_modules", "vitest", "vitest.mjs");

const SELF = "support/failpoint-lock-given-back.test.ts";

/** The test files that hold the fail-point lock for the whole file (`holdFailPoints()` at the top level), this one aside. */
const HOLDERS = readdirSync(join(ROOT, "tests"), { recursive: true, encoding: "utf8" })
  .filter((path) => path.endsWith(".test.ts") && path !== SELF)
  .filter((path) => /^holdFailPoints\(\);$/mu.test(readFileSync(join(ROOT, "tests", path), "utf8")))
  .map((path) => `tests/${path}`)
  .sort();

// the file's run switches the server's fail point off as it takes its lock (another lock: its URL is another): held
// here, so that no other file has one set meanwhile
holdFailPoints();

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** Runs `file` in a vitest of its own whose every connection refuses to start; what is left in its lock folder. */
async function leftAfterRefusedStart(
  file: string,
): Promise<{ status: number | null; left: string[] }> {
  const shared = mkdtempSync(join(tmpdir(), "lock-"));
  folders.push(shared);
  const run = await runNode(
    [VITEST, "run", file, "--config", "vitest.config.ts", "--maxWorkers=1", "--reporter=dot"],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        // a write concern under majority: the connection's constructor refuses it (MongoDurabilityError)
        AGBOSS_MONGODB_TEST_URL: `${REPLICA_SET_URL}&w=1`,
        AGBOSS_SHARED_TMPDIR: shared,
        STRYKER_MUTATOR_WORKER: "lock-given-back",
      },
    },
  );
  return { status: run.status, left: readdirSync(shared).filter((name) => name.endsWith(".lock")) };
}

describe("agbossjs/mongodb#118: the fail-point lock is given back after a start that was refused", () => {
  it("the holders are found", () => {
    expect(HOLDERS).toEqual(expect.arrayContaining(["tests/integration/retries.test.ts"]));
  });

  it.each(HOLDERS)("%s", { timeout: 120_000 }, async (file) => {
    const { status, left } = await leftAfterRefusedStart(file);

    // its tests failed on the refused start (a run that passed proves nothing here)
    expect(status).toBe(1);
    expect(left).toEqual([]);
  });
});
