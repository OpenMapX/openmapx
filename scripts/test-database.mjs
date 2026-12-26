// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: Explicit uncached test launcher.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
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
 * nothing but the database, which `withWorkerDatabases` gives each worker. */
export function databaseTestWorkers(env = process.env) {
  const value = env.OPENMAPX_TEST_DATABASE_WORKERS?.trim() || "1";
  if (!/^[1-8]$/.test(value))
    throw new Error("OPENMAPX_TEST_DATABASE_WORKERS must be a number from 1 to 8");
  return Number(value);
}

/** Give each worker a fresh clone. Never reclaim a name from a previous run. */
export async function withWorkerDatabases(env, workers, connect, run) {
  const child = { ...env };
  const templates = new Map();
  for (const key of databaseVariables) {
    if (!env[key]) continue;
    const url = new URL(env[key]);
    const name = decodeURIComponent(url.pathname.slice(1));
    // postgres.js accepts database overrides independently of the URL path.
    if (
      !/^[a-z0-9_]{1,63}$/.test(name) ||
      url.searchParams.has("dbname") ||
      url.searchParams.has("database")
    )
      throw new Error(
        "A parallel database run needs a 1–63 character database name (a-z, 0-9 and _) in the URL path only",
      );
    if (!templates.has(url.href))
      templates.set(url.href, { name, base: `openmapx_${randomUUID().replaceAll("-", "")}` });
    url.pathname = `/${templates.get(url.href).base}`;
    child[key] = url.href;
  }

  // Register each drop only after CREATE succeeds. Dispose in reverse order,
  // including when another clone fails or Vitest exits unsuccessfully.
  await using cleanup = new AsyncDisposableStack();
  for (const [url, { name, base }] of templates) {
    const admin = new URL(url);
    admin.pathname = "/postgres";
    const sql = connect(admin.href, { max: 1, onnotice: () => {} });
    cleanup.defer(() => sql.end({ timeout: 5 }));
    for (let worker = 1; worker <= workers; worker++) {
      const copy = `${base}_w${worker}`;
      await sql.unsafe(`CREATE DATABASE "${copy}" TEMPLATE "${name}"`);
      cleanup.defer(() => sql.unsafe(`DROP DATABASE "${copy}" WITH (FORCE)`));
    }
  }
  return await run(child);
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
    const run = (environment) => {
      const result = spawnSync(process.execPath, [vitest, ...args], {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        env: environment,
        stdio: "inherit",
      });
      if (result.error) throw result.error;
      process.exitCode = result.status ?? 1;
    };
    if (workers > 1) {
      const { default: connect } = await import(
        createRequire(new URL("../apps/api/package.json", import.meta.url)).resolve("postgres")
      );
      await withWorkerDatabases(env, workers, connect, run);
    } else {
      run(env);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
