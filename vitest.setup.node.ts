// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: Vitest does not run through Turbo.
import fs from "node:fs";
import { open } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

// Setup for the `node` vitest project.
//
// Unit suites may load the real auth module through administrative consumers.
// Supply an explicit test credential here; production still requires its own
// configured secret, and secret-policy tests pass isolated environments.
process.env.BETTER_AUTH_SECRET ??= "openmapx-node-tests-only-auth-secret";

// A database run with several workers (scripts/test-database.mjs) made one copy
// of the migrated database for each. A worker runs one file at a time.
if (Number(process.env.OPENMAPX_TEST_DATABASE_WORKERS ?? "1") > 1) {
  for (const name of [
    "DATABASE_URL",
    "OPENMAPX_ADMIN_JOB_TEST_DATABASE_URL",
    "OPENMAPX_DATA_EXECUTION_TEST_DATABASE_URL",
  ]) {
    const value = process.env[name];
    if (!value) continue;
    const url = new URL(value);
    url.pathname += `_w${process.env.VITEST_POOL_ID}`;
    process.env[name] = url.href;
  }
}

// Flushing the drive only matters when the machine loses power, which no test
// here can cause. macOS flushes the whole drive on every fsync, so the suites
// that commit generations, leases and backups spent most of their time waiting
// for it. A bad descriptor still fails, and tests can still replace or observe
// these functions. Processes that a test starts flush as usual.
fs.fsyncSync = (descriptor) => {
  fs.fstatSync(descriptor);
};
syncBuiltinESMExports();

const handle = await open(import.meta.filename, "r");
const fileHandle: { sync(this: fs.promises.FileHandle): Promise<void> } =
  Object.getPrototypeOf(handle);
await handle.close();
fileHandle.sync = async function () {
  await this.stat();
};
