import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATION_LOCK_KEY, type MigrationLogger, startMigrations } from "../migration-runner.js";

const MIGRATIONS = join(import.meta.dirname, "..", "migrations");
const SLOW_MIGRATION = "9999_slow_test_migration";

const integration = describe.runIf(process.env.OPENMAPX_RUN_DATABASE_TESTS === "1");

let container: StartedPostgreSqlContainer;
let tempDir: string;

interface LogLine {
  level: "info" | "warn";
  fields: Record<string, unknown>;
  message: string;
}

function recordingLogger(): MigrationLogger & { lines: LogLine[] } {
  const lines: LogLine[] = [];
  return {
    lines,
    info: (fields, message) => lines.push({ level: "info", fields, message }),
    warn: (fields, message) => lines.push({ level: "warn", fields, message }),
  };
}

/** The production migrations followed by one that sleeps until it is stopped. */
function migrationsWithSlowTail(): string {
  const folder = join(tempDir, "slow");
  cpSync(MIGRATIONS, folder, { recursive: true });
  const journalPath = join(folder, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  const last = journal.entries.at(-1);
  journal.entries.push({ ...last, idx: last.idx + 1, when: last.when + 1, tag: SLOW_MIGRATION });
  writeFileSync(journalPath, JSON.stringify(journal));
  writeFileSync(join(folder, `${SLOW_MIGRATION}.sql`), "SELECT pg_sleep(120);");
  return folder;
}

async function freshDatabase(name: string): Promise<string> {
  const admin = postgres(container.getConnectionUri(), { max: 1 });
  try {
    await admin.unsafe(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.end({ timeout: 5 });
  }
  const url = new URL(container.getConnectionUri());
  url.pathname = `/${name}`;
  const sql = postgres(url.toString(), { max: 1, onnotice: () => {} });
  try {
    await sql`CREATE EXTENSION IF NOT EXISTS postgis`;
  } finally {
    await sql.end({ timeout: 5 });
  }
  return url.toString();
}

function session(url: string): Sql {
  return postgres(url, {
    max: 1,
    onnotice: () => {},
    connection: { application_name: "migration-runner-test" },
  });
}

async function until(condition: () => Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("condition not reached in time");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

integration("startup migration runner", () => {
  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "migration-runner-"));
    container = await new PostgreSqlContainer(
      "ghcr.io/baosystems/postgis:19-3.7@sha256:3b2dd2f3245f62658591f8e8ca18fc39c3c4d0421d2b48cdcb3dc545a284e731",
    )
      .withStartupTimeout(60_000)
      .start();
  }, 180_000);

  afterAll(async () => {
    await container?.stop();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("names the migrations it applies, and none once the schema is current", async () => {
    const url = await freshDatabase("names");
    const control = postgres(url, { max: 2 });
    try {
      const journal = JSON.parse(readFileSync(join(MIGRATIONS, "meta", "_journal.json"), "utf8"));
      const tags = journal.entries.map((entry: { tag: string }) => entry.tag);

      const firstLog = recordingLogger();
      const first = startMigrations({
        session: session(url),
        control,
        migrationsFolder: MIGRATIONS,
        log: firstLog,
      });
      expect(await first.done).toEqual(tags);
      expect(firstLog.lines).toContainEqual({
        level: "info",
        fields: { migrations: tags },
        message: `Applying ${tags.length} database migrations`,
      });

      const secondLog = recordingLogger();
      const second = startMigrations({
        session: session(url),
        control,
        migrationsFolder: MIGRATIONS,
        log: secondLog,
      });
      expect(await second.done).toEqual([]);
      expect(secondLog.lines).toEqual([]);
    } finally {
      await control.end({ timeout: 5 });
    }
  }, 120_000);

  it("accepts extension revocation checks without remote disable or advisory overrides", async () => {
    const url = await freshDatabase("extension_advisories");
    const control = postgres(url, { max: 2 });
    try {
      await startMigrations({
        session: session(url),
        control,
        migrationsFolder: MIGRATIONS,
        log: recordingLogger(),
      }).done;
      await control`INSERT INTO system_setting (key, value) VALUES ('extensions.revocationCheck', 'false')`;
      expect(
        await control`SELECT key, value FROM system_setting WHERE key LIKE 'extensions.%'`,
      ).toEqual([{ key: "extensions.revocationCheck", value: false }]);
      await expect(control`INSERT INTO system_setting (key, value)
        VALUES ('extensions.remoteDisable', 'false')`).rejects.toMatchObject({
        constraint_name: "system_setting_key_check",
      });
      expect(await control`SELECT to_regclass('extension_advisory_ack') AS ack`).toEqual([
        { ack: null },
      ]);
    } finally {
      await control.end({ timeout: 5 });
    }
  }, 90000);

  it("waits for another instance's migration lock before migrating", async () => {
    const url = await freshDatabase("locked");
    const control = postgres(url, { max: 2 });
    const holder = session(url);
    try {
      await holder`SELECT pg_advisory_lock(${MIGRATION_LOCK_KEY.toString()}::bigint)`;
      const log = recordingLogger();
      const run = startMigrations({
        session: session(url),
        control,
        migrationsFolder: MIGRATIONS,
        log,
        progressIntervalMs: 200,
      });
      let finished = false;
      void run.done.then(() => {
        finished = true;
      });

      await until(async () =>
        log.lines.some(
          (line) => line.message === "Still waiting for another API instance to finish migrating",
        ),
      );
      expect(log.lines[0]?.message).toBe(
        "Waiting for another API instance to finish migrating the database",
      );
      expect(finished).toBe(false);
      const [table] = await control<{ exists: boolean }[]>`
        SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS exists
      `;
      expect(table?.exists).toBe(false);

      await holder`SELECT pg_advisory_unlock(${MIGRATION_LOCK_KEY.toString()}::bigint)`;
      expect((await run.done).length).toBeGreaterThan(0);
    } finally {
      await holder.end({ timeout: 5 });
      await control.end({ timeout: 5 });
    }
  }, 120_000);

  it("reports the running statement and rolls back at once when cancelled", async () => {
    const url = await freshDatabase("cancelled");
    const control = postgres(url, { max: 2 });
    try {
      const log = recordingLogger();
      const run = startMigrations({
        session: session(url),
        control,
        migrationsFolder: migrationsWithSlowTail(),
        log,
        progressIntervalMs: 200,
      });
      const outcome = run.done.then(
        () => "applied",
        () => "failed",
      );

      await until(async () =>
        log.lines.some(
          (line) =>
            line.message === "Still applying database migrations" &&
            String(line.fields.statement).includes("pg_sleep"),
        ),
      );

      const cancelledAt = Date.now();
      await run.cancel();
      expect(await outcome).toBe("failed");
      expect(Date.now() - cancelledAt).toBeLessThan(10_000);
      expect(log.lines.at(-1)).toEqual({
        level: "warn",
        fields: {
          migrations: expect.arrayContaining([SLOW_MIGRATION]),
          statement: "SELECT pg_sleep(120);",
        },
        message: "The database migration ended at this statement",
      });

      const sessions = await control`
        SELECT 1 FROM pg_stat_activity WHERE application_name = 'migration-runner-test'
      `;
      expect(sessions).toHaveLength(0);
      // The whole pending batch ran in one transaction, so nothing was recorded.
      const [recorded] = await control<{ exists: boolean }[]>`
        SELECT EXISTS (SELECT 1 FROM drizzle.__drizzle_migrations) AS exists
      `;
      expect(recorded?.exists).toBe(false);
      const [lock] = await control<{ locked: boolean }[]>`
        SELECT pg_try_advisory_lock(${MIGRATION_LOCK_KEY.toString()}::bigint) AS locked
      `;
      expect(lock?.locked).toBe(true);
    } finally {
      await control.end({ timeout: 5 });
    }
  }, 120_000);
});
