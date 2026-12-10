import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BACKUP_DATABASE_STATE_SQL,
  type DatabaseFingerprint,
  fingerprintAtHead,
  INSTALLED_EXTENSIONS_SQL,
  parseBackupDatabaseState,
  parseInstalledExtensionsOutput,
  readDatabaseFingerprint,
  sameFingerprint,
} from "../database-fingerprint";

describe("the backup's database state read", () => {
  it("parses the newest migration, the fence and the pending replay", () => {
    expect(parseBackupDatabaseState("2000|f|f|\n")).toEqual({
      newestMigrationAt: 2000,
      fenceHeld: false,
      replayPending: false,
      installedExtensions: [],
    });
    expect(parseBackupDatabaseState("0|t|t|\n")).toEqual({
      newestMigrationAt: null,
      fenceHeld: true,
      replayPending: true,
      installedExtensions: [],
    });
  });

  it("decodes the installed extensions' ids and versions, whatever they hold", () => {
    const hex = (value: string) => Buffer.from(value, "utf8").toString("hex");
    expect(
      parseBackupDatabaseState(
        `2000|f|f|${hex("demo-ext")}:${hex("1.2.0")},${hex("odd")}:${hex("1|2,3:\nä")},${hex("none")}:\n`,
      ).installedExtensions,
    ).toEqual([
      { id: "demo-ext", version: "1.2.0" },
      { id: "odd", version: "1|2,3:\nä" },
      { id: "none", version: "" },
    ]);
  });

  it.each([
    "2000|0|",
    "2000|f",
    "2000|f|f",
    "2000|f|f|f",
    "x|f|f|",
    "2000|true|f|",
    "2000|f|f|6:1",
  ])("refuses the unexpected output %j", (output) => {
    expect(() => parseBackupDatabaseState(output)).toThrow();
  });

  it("names the backup database state in a bad migration timestamp's error", () => {
    expect(() => parseBackupDatabaseState("x|f|f|")).toThrow(
      'Invalid migration timestamp in backup database state: "x"',
    );
  });

  it("reads each optional table only after finding it", () => {
    expect(BACKUP_DATABASE_STATE_SQL).toContain(
      "WHEN to_regclass('data_manager.configuration_fence') IS NULL THEN false",
    );
    expect(BACKUP_DATABASE_STATE_SQL).toContain(
      "WHEN to_regclass('public.restore_replay_pending') IS NULL THEN false",
    );
    expect(BACKUP_DATABASE_STATE_SQL).toContain("status = ''prepared''");
    expect(BACKUP_DATABASE_STATE_SQL).toContain(
      "WHEN to_regclass('public.installed_extension') IS NULL THEN ''",
    );
  });

  it("reads the installed extensions alone, guarded as the state read guards them", () => {
    expect(INSTALLED_EXTENSIONS_SQL.startsWith("SELECT CASE WHEN to_regclass(")).toBe(true);
    expect(
      BACKUP_DATABASE_STATE_SQL.endsWith(INSTALLED_EXTENSIONS_SQL.slice("SELECT ".length)),
    ).toBe(true);
    expect(INSTALLED_EXTENSIONS_SQL).not.toContain("drizzle");
    const hex = (value: string) => Buffer.from(value, "utf8").toString("hex");
    expect(parseInstalledExtensionsOutput(`${hex("demo-ext")}:${hex("1.2.0")}\n`)).toEqual([
      { id: "demo-ext", version: "1.2.0" },
    ]);
    expect(parseInstalledExtensionsOutput("\n")).toEqual([]);
    expect(() => parseInstalledExtensionsOutput("6:1")).toThrow();
  });

  it("reads one row, id character and version character past what a manifest records", () => {
    expect(BACKUP_DATABASE_STATE_SQL).toContain("left(id, 65)");
    expect(BACKUP_DATABASE_STATE_SQL).toContain("left(installed_version, 257)");
    expect(BACKUP_DATABASE_STATE_SQL).toContain(
      "FROM (SELECT id, installed_version FROM public.installed_extension ORDER BY id LIMIT 513) e",
    );
  });
});

let infraDir: string;

function fakeClock() {
  let current = 0;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => current,
    sleep: async (ms: number, signal?: AbortSignal) => {
      if (signal?.aborted) throw signal.reason ?? new Error("aborted");
      sleeps.push(ms);
      current += ms;
    },
  };
}

const fp = (
  newestMigrationAt: number | null,
  count: number,
  newestAppliedAt: number | null,
): DatabaseFingerprint => ({
  newestMigrationAt,
  extensionMigrations: { count, newestAppliedAt },
});

beforeEach(() => {
  infraDir = mkdtempSync(join(tmpdir(), "openmapx-db-fp-"));
});

afterEach(() => {
  rmSync(infraDir, { recursive: true, force: true });
});

describe("readDatabaseFingerprint", () => {
  it("reads the three values through docker compose exec with PGTZ=UTC", async () => {
    const run = vi.fn().mockResolvedValue({ stdout: "1767000000000|3|1764562980000\n" });
    await expect(readDatabaseFingerprint(infraDir, { run })).resolves.toEqual({
      newestMigrationAt: 1767000000000,
      extensionMigrations: { count: 3, newestAppliedAt: 1764562980000 },
    });
    const args = run.mock.calls[0]?.[0];
    expect(args?.[0]).toBe("exec");
    expect(args).not.toContain("compose");
    expect(args).toEqual(
      expect.arrayContaining([
        "exec",
        "-T",
        "-e",
        "PGTZ=UTC",
        "postgis",
        "psql",
        "-U",
        "postgres",
        "-d",
        "openmapx",
      ]),
    );
    const sql = args?.at(-1);
    expect(sql).toContain("to_regclass('public.extension_migration')");
  });

  it("defers compose prefix construction to the default runner and wraps prefix errors", async () => {
    writeFileSync(join(infraDir, ".env"), "UID=not-a-number\n");
    const run = vi.fn().mockResolvedValue({ stdout: "1767000000000|0|\n" });
    await expect(readDatabaseFingerprint(infraDir, { run })).resolves.toMatchObject({
      newestMigrationAt: 1767000000000,
    });
    await expect(readDatabaseFingerprint(infraDir, { retryForMs: 0 })).rejects.toThrow(
      /Database fingerprint unavailable: .*; postgis must be running$/,
    );
  });

  it("reads drizzle.__drizzle_migrations.created_at directly without applying extract to it", async () => {
    const run = vi.fn().mockResolvedValue({ stdout: "1767000000000|0|\n" });
    await readDatabaseFingerprint(infraDir, { run });
    const sql = String(run.mock.calls[0]?.[0].at(-1) ?? "");
    expect(sql).toContain("coalesce(max(created_at), 0)");
    expect(sql).not.toMatch(/extract\s*\([^)]*created_at/i);
    expect(sql).toContain("(extract(epoch from max(applied_at)) * 1000)::bigint");
  });

  it("reads an absent extension_migration table as count 0", async () => {
    const run = vi.fn().mockResolvedValue({ stdout: "1767000000000|0|\n" });
    expect((await readDatabaseFingerprint(infraDir, { run })).extensionMigrations).toEqual({
      count: 0,
      newestAppliedAt: null,
    });
  });

  it("reads an empty drizzle migrations table as null newestMigrationAt", async () => {
    const run = vi.fn().mockResolvedValue({ stdout: "0|0|\n" });
    await expect(readDatabaseFingerprint(infraDir, { run })).resolves.toEqual({
      newestMigrationAt: null,
      extensionMigrations: { count: 0, newestAppliedAt: null },
    });
  });

  it("returns the fingerprint when the third read succeeds after two failures", async () => {
    const clock = fakeClock();
    const run = vi
      .fn()
      .mockRejectedValueOnce(new Error("refused"))
      .mockRejectedValueOnce(new Error("refused"))
      .mockResolvedValue({ stdout: "1|0|\n" });
    await expect(
      readDatabaseFingerprint(infraDir, { run, now: clock.now, sleep: clock.sleep }),
    ).resolves.toMatchObject({ newestMigrationAt: 1 });
    expect(run).toHaveBeenCalledTimes(3);
    expect(clock.sleeps).toEqual([5_000, 5_000]);
  });

  it("retries every five seconds while PostgreSQL restarts and gives up after five minutes", async () => {
    const clock = fakeClock();
    const run = vi.fn(async () => {
      if (run.mock.calls.length > 70) return { stdout: "1|0|\n" };
      throw new Error("connection refused");
    });
    await expect(
      readDatabaseFingerprint(infraDir, {
        run,
        now: clock.now,
        sleep: clock.sleep,
        retryForMs: 300_000,
      }),
    ).rejects.toThrow(
      "Database fingerprint unavailable: connection refused; postgis must be running",
    );
    expect(clock.sleeps).toHaveLength(60);
    expect(clock.sleeps.every((ms) => ms === 5_000)).toBe(true);
    expect(run.mock.calls.length).toBeLessThanOrEqual(61);
    expect(run).toHaveBeenCalledTimes(61);
  });

  it("caps the final retry sleep at the time remaining", async () => {
    const clock = fakeClock();
    const run = vi.fn(async () => {
      if (run.mock.calls.length > 10) return { stdout: "1|0|\n" };
      throw new Error("connection refused");
    });
    await expect(
      readDatabaseFingerprint(infraDir, {
        run,
        now: clock.now,
        sleep: clock.sleep,
        retryForMs: 12_000,
      }),
    ).rejects.toThrow(
      "Database fingerprint unavailable: connection refused; postgis must be running",
    );
    expect(clock.sleeps).toEqual([5_000, 5_000, 2_000]);
    expect(run).toHaveBeenCalledTimes(4);
  });

  it("still waits the default retry interval when only now is injected", async () => {
    vi.useFakeTimers();
    try {
      const run = vi
        .fn()
        .mockRejectedValueOnce(new Error("refused"))
        .mockResolvedValue({ stdout: "1|0|\n" });
      let settled = false;
      const promise = readDatabaseFingerprint(infraDir, {
        run,
        now: () => Date.now(),
      }).finally(() => {
        settled = true;
      });

      await vi.advanceTimersByTimeAsync(4_999);
      expect(run).toHaveBeenCalledTimes(1);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await expect(promise).resolves.toMatchObject({ newestMigrationAt: 1 });
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry when retryForMs is 0", async () => {
    const run = vi.fn().mockRejectedValue(new Error("postgis down"));
    await expect(readDatabaseFingerprint(infraDir, { run, retryForMs: 0 })).rejects.toThrow(
      "Database fingerprint unavailable: postgis down; postgis must be running",
    );
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("fingerprint comparisons", () => {
  it("compares fingerprints by all three values", () => {
    expect(sameFingerprint(fp(1, 0, null), fp(1, 0, null))).toBe(true);
    expect(sameFingerprint(fp(1, 0, null), fp(1, 1, 5))).toBe(false);
    expect(sameFingerprint(fp(1, 1, 5), fp(2, 1, 5))).toBe(false);
    expect(sameFingerprint(fp(1, 1, 5), fp(1, 1, 6))).toBe(false);
  });

  it("checks whether the database matches a release migration head", () => {
    expect(fingerprintAtHead(fp(100, 0, null), { tag: "0001_a", when: 100 })).toBe(true);
    expect(fingerprintAtHead(fp(200, 0, null), { tag: "0001_a", when: 100 })).toBe(false);
    expect(fingerprintAtHead(fp(null, 0, null), { tag: "0001_a", when: 100 })).toBe(false);
  });
});
