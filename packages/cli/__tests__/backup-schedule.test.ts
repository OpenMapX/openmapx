import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { services } from "@openmapx/core/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deleteBackup, pruneExpiredBackups } from "../src/commands/backup";
import { dockerCompose, listReadyServices } from "../src/lib/backup-common";
import { runDueBackup } from "../src/lib/backup-schedule";
import { formatOneManifest, writeScheduledBackup } from "./helpers/backup-manifest";
import { writeRecoveryKitSources } from "./helpers/recovery-kit-sources";

vi.mock("../src/lib/backup-common", async (original) => ({
  ...(await original<typeof import("../src/lib/backup-common")>()),
  dockerCompose: vi.fn(),
  listReadyServices: vi.fn(async () => new Set(["postgis"])),
}));

const JOB = "6f1e2d3c-4b5a-4987-8a6b-5c4d3e2f1a0b";
const NOW = new Date("2026-03-16T06:00:00Z");
let root: string;
let infraDir: string;
/** The backups an off-host copy reads. */
let reading: string[];

const kept = (name: string) => existsSync(join(infraDir, "backups", name));
function backup(name: string, createdAt: string) {
  const directory = join(infraDir, "backups", name);
  mkdirSync(directory, { mode: 0o700 });
  const manifest = formatOneManifest({ name, createdAt, services: [] });
  writeFileSync(join(directory, "manifest.json"), JSON.stringify(manifest), { mode: 0o600 });
}

const create = vi.fn(async (_options: { name: string }): Promise<unknown> => undefined);
const remove = vi.fn((name: string) => deleteBackup({ rootDir: root, name }));
const run = () =>
  runDueBackup(
    root,
    {
      create,
      discover: async () => [{ id: "postgis", volumes: [{ mode: "pg_dump" }] }],
      remove,
      prune: async (options) => {
        await pruneExpiredBackups({ ...options, rootDir: root, now: NOW });
      },
      restoreTest: async () => null,
    },
    () => NOW,
  );

function configure(env: string) {
  writeFileSync(join(infraDir, ".env"), `BACKUPS_VERIFY_WEEKLY=false\n${env}\n`, { mode: 0o600 });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-backup-schedule-"));
  infraDir = join(root, "infra", "docker");
  mkdirSync(join(infraDir, "backups"), { recursive: true, mode: 0o700 });
  mkdirSync(join(infraDir, "state"), { mode: 0o700 });
  writeRecoveryKitSources(infraDir);
  writeFileSync(join(infraDir, "state", "instance-id"), "4c1f3a52-8d0e-4b7a-9e21-6f5d8c3b2a10", {
    mode: 0o600,
  });
  vi.stubEnv("OPENMAPX_ROOT_DIR", root);
  vi.spyOn(console, "error").mockImplementation(() => {});
  reading = [];
  // The platform database: no earlier attempt, and today's slot is free.
  vi.mocked(dockerCompose).mockImplementation(async (_ctx, args) => {
    const sql = args.at(-1) ?? "";
    if (sql.includes("backup.copy.run")) return JSON.stringify({ reading });
    if (sql.includes("WITH due AS") || sql.includes("UPDATE public.admin_job")) return JOB;
    return "null";
  });
  backup("expired", "2026-01-01T00:00:00.000Z");
  backup("copied", "2026-01-02T00:00:00.000Z");
  backup("recent", "2026-03-10T00:00:00.000Z");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  create.mockReset();
  remove.mockClear();
  rmSync(root, { recursive: true, force: true });
});

it("deletes expired backups without daily backups, except one an off-host copy reads", async () => {
  configure("BACKUPS_SCHEDULE_ENABLED=false");
  reading = ["copied"];
  const manifest = join(infraDir, "backups", "copied", "manifest.json");
  const before = readFileSync(manifest, "utf8");
  await expect(run()).resolves.toBe("idle");
  expect(create).not.toHaveBeenCalled();
  expect([kept("expired"), kept("copied"), kept("recent")]).toEqual([false, true, true]);
  // The copy refuses a manifest that changed since it was queued.
  expect(readFileSync(manifest, "utf8")).toBe(before);
  reading = [];
  await run();
  expect(kept("copied")).toBe(false);
});

it("keeps to the age limit it read at the start while .env is being rewritten", async () => {
  configure("BACKUPS_SCHEDULE_TIME=04:23\nRETENTION_BACKUP_DAYS=90");
  create.mockImplementation(async () => writeFileSync(join(infraDir, ".env"), ""));
  await expect(run()).resolves.toBe("created");
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ retentionDays: 90 }));
  expect(kept("expired")).toBe(true);
});

it("deletes nothing while .env is empty", async () => {
  writeFileSync(join(infraDir, ".env"), "", { mode: 0o600 });
  await expect(run()).rejects.toThrow("infra/docker/.env");
  expect(create).not.toHaveBeenCalled();
  expect(kept("expired")).toBe(true);
});

it.each([
  ["without migration metadata", null],
  ["of a newer release", { tag: null, when: Number.MAX_SAFE_INTEGER }],
])("does not count a backup %s, which this release does not restore", async (_case, migration) => {
  configure("BACKUPS_SCHEDULE_ENABLED=false\nBACKUPS_KEEP_LOCAL=1");
  writeScheduledBackup(infraDir, "older", { createdAt: "2026-03-13T04:23:00.000Z" });
  writeScheduledBackup(infraDir, "good", { createdAt: "2026-03-14T04:23:00.000Z" });
  writeScheduledBackup(infraDir, "refused", {
    createdAt: "2026-03-15T04:23:00.000Z",
    databaseMigration: migration,
  });
  await expect(run()).resolves.toBe("idle");
  expect(remove.mock.calls).toEqual([["older"]]);
  expect([kept("good"), kept("refused")]).toEqual([true, true]);
});

it("deletes nothing beyond the count while the running release cannot be read", async () => {
  configure("BACKUPS_SCHEDULE_ENABLED=false\nBACKUPS_KEEP_LOCAL=1");
  for (const day of [13, 14])
    writeScheduledBackup(infraDir, `d${day}`, { createdAt: `2026-03-${day}T04:23:00.000Z` });
  const applied = join(infraDir, services.CURRENT_CONFIGURATION);
  mkdirSync(applied, { recursive: true });
  await expect(run()).resolves.toBe("idle");
  expect(remove).not.toHaveBeenCalled();
  rmSync(applied, { recursive: true });
  await run();
  expect(remove.mock.calls).toEqual([["d13"]]);
});

it("deletes only expired backups after a failed daily backup and reports its failure", async () => {
  configure("BACKUPS_SCHEDULE_TIME=04:23\nBACKUPS_KEEP_LOCAL=1");
  for (const day of [13, 14])
    writeScheduledBackup(infraDir, `d${day}`, { createdAt: `2026-03-${day}T04:23:00.000Z` });
  const failure = Error("disk full");
  create.mockImplementation(async () => {
    expect(kept("expired")).toBe(true);
    throw failure;
  });
  await expect(run()).rejects.toBe(failure);
  expect([kept("expired"), kept("recent")]).toEqual([false, true]);
  expect(remove).not.toHaveBeenCalled();
});

it("reports the failed daily backup when old backups cannot be deleted either", async () => {
  configure("BACKUPS_SCHEDULE_TIME=04:23");
  const failure = Error("disk full");
  create.mockImplementation(async () => {
    vi.mocked(dockerCompose).mockRejectedValue(Error("offline"));
    throw failure;
  });
  await expect(run()).rejects.toBe(failure);
  expect(kept("expired")).toBe(true);
});

it("leaves expired backups alone while the database is stopped", async () => {
  configure("BACKUPS_SCHEDULE_TIME=04:23");
  vi.mocked(listReadyServices).mockResolvedValueOnce(new Set());
  await expect(run()).resolves.toBe("busy");
  expect(kept("expired")).toBe(true);
});
