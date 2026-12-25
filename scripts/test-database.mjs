// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: Explicit uncached test launcher.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { nightlyDatabaseGroups, shardDatabaseCommand } from "./database-test-shards.mjs";

const groups = JSON.parse(readFileSync(new URL("./database-test-groups.json", import.meta.url)));
const databaseVariables = [
  "DATABASE_URL",
  "OPENMAPX_ADMIN_JOB_TEST_DATABASE_URL",
  "OPENMAPX_DATA_EXECUTION_TEST_DATABASE_URL",
];

/** How many test files run at once. CI sets it for the groups whose files share
 * nothing but the database, which `createWorkerDatabases` gives each worker. */
export function databaseTestWorkers(env = process.env) {
  const value = env.OPENMAPX_TEST_DATABASE_WORKERS?.trim() || "1";
  if (!/^[1-8]$/.test(value))
    throw new Error("OPENMAPX_TEST_DATABASE_WORKERS must be a number from 1 to 8");
  return Number(value);
}

/**
 * Copies every configured database once per worker, as `<name>_w<worker>`.
 * vitest.setup.node.ts points a worker at its own copies, so files that run at
 * the same time never see each other's rows, locks or sessions.
 */
export async function createWorkerDatabases(env, workers, connect) {
  const urls = new Set(databaseVariables.flatMap((name) => (env[name] ? [env[name]] : [])));
  for (const url of urls) {
    const admin = new URL(url);
    const name = decodeURIComponent(admin.pathname.slice(1));
    if (!/^[a-z0-9_]+$/.test(name))
      throw new Error("A parallel database run needs a database name of a-z, 0-9 and _");
    admin.pathname = "/postgres";
    const sql = connect(admin.href, { max: 1, onnotice: () => {} });
    try {
      for (let worker = 1; worker <= workers; worker += 1) {
        await sql.unsafe(`DROP DATABASE IF EXISTS "${name}_w${worker}" WITH (FORCE)`);
        await sql.unsafe(`CREATE DATABASE "${name}_w${worker}" TEMPLATE "${name}"`);
      }
    } finally {
      await sql.end({ timeout: 5 });
    }
  }
}

export function createDatabaseTestCommand(group = "all", env = process.env) {
  if (group !== "all" && !Object.hasOwn(groups, group)) {
    throw new Error(`Unknown database test group: ${group}`);
  }
  const workers = databaseTestWorkers(env);
  // The other groups kill processes, restore whole servers or change the host.
  if (workers > 1 && !["api-privacy", "ingestion"].includes(group))
    throw new Error(`The database test group ${group} runs one file at a time`);
  const runsRestoreSuites = group === "all" || group === "export-restore";
  if (
    !env.DATABASE_URL?.trim() &&
    !(
      group === "ingestion" &&
      env.OPENMAPX_DATA_EXECUTION_TEST_DATABASE_URL?.trim() &&
      env.OPENMAPX_ADMIN_JOB_TEST_DATABASE_URL?.trim()
    )
  ) {
    throw new Error("DATABASE_URL must identify an owned, migrated disposable database");
  }
  return {
    args: [
      "run",
      "--project",
      "node",
      `--maxWorkers=${workers}`,
      "--bail=1",
      ...(group === "all"
        ? Object.entries(groups)
            .filter(([name]) => !nightlyDatabaseGroups.includes(name))
            .flatMap(([, files]) => files)
        : groups[group]),
    ],
    env: {
      ...env,
      OPENMAPX_RUN_DATABASE_TESTS: "1",
      OPENMAPX_ADMIN_JOB_TEST_DATABASE_URL:
        env.OPENMAPX_ADMIN_JOB_TEST_DATABASE_URL ?? env.DATABASE_URL,
      OPENMAPX_DATA_EXECUTION_TEST_DATABASE_URL:
        env.OPENMAPX_DATA_EXECUTION_TEST_DATABASE_URL ?? env.DATABASE_URL,
      OPENMAPX_RUN_RESTORE_DATABASE_TESTS: runsRestoreSuites ? "1" : "0",
    },
  };
}

if (import.meta.main) {
  try {
    if (
      process.argv.length > 4 ||
      (process.argv[3] && !/^[1-9][0-9]*\/[1-9][0-9]*$/.test(process.argv[3]))
    )
      throw new Error("Usage: pnpm test:database [group] [part/total]");
    let command = createDatabaseTestCommand(process.argv[2]);
    // Vitest without file filters runs every suite. Only an unsharded nightly
    // group may have no files, and then runs nothing; any other group without
    // files, and a shard of one (its workflow's configured shards included),
    // is a mistake.
    if (command.args.length === command.args.indexOf("--bail=1") + 1) {
      if (!nightlyDatabaseGroups.includes(process.argv[2]) || process.argv[3])
        throw new Error(`${process.argv[2] ?? "all"} has no test files`);
      console.log(`${process.argv[2]} has no test files; nothing to run.`);
      process.exit(0);
    }
    const vitestPackage = createRequire(import.meta.url).resolve("vitest/package.json");
    const vitest = resolve(dirname(vitestPackage), "vitest.mjs");
    if (process.argv[3])
      command = shardDatabaseCommand({
        group: process.argv[2],
        shard: process.argv[3],
        command,
        receiptPath: process.env.OPENMAPX_TEST_SHARD_RECEIPT,
        collect(args) {
          const result = spawnSync(process.execPath, [vitest, ...args], {
            cwd: fileURLToPath(new URL("..", import.meta.url)),
            env: command.env,
            encoding: "utf8",
            maxBuffer: 32 * 1024 * 1024,
            timeout: 90000,
          });
          if (result.error || result.status !== 0)
            throw new Error(`Vitest inventory failed: ${result.error?.message ?? result.stderr}`);
          return JSON.parse(result.stdout);
        },
      });
    const { args, env } = command;
    const workers = databaseTestWorkers(env);
    if (workers > 1) {
      const { default: connect } = await import(
        createRequire(new URL("../apps/api/package.json", import.meta.url)).resolve("postgres")
      );
      await createWorkerDatabases(env, workers, connect);
    }
    const result = spawnSync(process.execPath, [vitest, ...args], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env,
      stdio: "inherit",
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
