import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type DatabaseFingerprint,
  fingerprintAtHead,
  readDatabaseFingerprint,
  sameFingerprint,
} from "../database-fingerprint";

let infraDir: string;

function fakeClock(stepMs = 5_000) {
  let current = 0;
  return {
    now: () => {
      const value = current;
      current += stepMs;
      return value;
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
    expect(run.mock.calls[0]?.[0]).toEqual(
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
    const sql = run.mock.calls[0]?.[0].at(-1);
    expect(sql).toContain("to_regclass('public.extension_migration')");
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
    const run = vi
      .fn()
      .mockRejectedValueOnce(new Error("refused"))
      .mockRejectedValueOnce(new Error("refused"))
      .mockResolvedValue({ stdout: "1|0|\n" });
    await expect(
      readDatabaseFingerprint(infraDir, { run, now: fakeClock().now }),
    ).resolves.toMatchObject({ newestMigrationAt: 1 });
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("retries while PostgreSQL restarts and gives up after five minutes", async () => {
    const clock = fakeClock();
    const run = vi.fn().mockRejectedValue(new Error("connection refused"));
    await expect(
      readDatabaseFingerprint(infraDir, { run, now: clock.now, retryForMs: 300_000 }),
    ).rejects.toThrow("Database fingerprint unavailable");
    expect(run.mock.calls.length).toBeGreaterThanOrEqual(60);
  });

  it("does not retry when retryForMs is 0", async () => {
    const run = vi.fn().mockRejectedValue(new Error("postgis down"));
    await expect(readDatabaseFingerprint(infraDir, { run, retryForMs: 0 })).rejects.toThrow(
      "Database fingerprint unavailable: postgis down",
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
