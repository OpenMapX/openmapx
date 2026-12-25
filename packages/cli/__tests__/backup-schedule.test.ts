import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pruneExpiredBackups } from "../src/commands/backup";
import { dockerCompose, listRunningServices } from "../src/lib/backup-common";
import { runDueBackup } from "../src/lib/backup-schedule";
import { formatOneManifest } from "./helpers/backup-manifest";
import { writeRecoveryKitSources } from "./helpers/recovery-kit-sources";

vi.mock("../src/lib/backup-common", async (original) => ({
  ...(await original<typeof import("../src/lib/backup-common")>()),
  dockerCompose: vi.fn(),
  listRunningServices: vi.fn(async () => new Set(["postgis"])),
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
const run = () =>
  runDueBackup(
    root,
    {
      create,
      discover: async () => [{ id: "postgis" }],
      remove: vi.fn(),
      prune: async (copied) => {
        await pruneExpiredBackups({
          rootDir: root,
          retentionDays: 30,
          reading: copied,
          now: NOW,
        });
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
  rmSync(root, { recursive: true, force: true });
});

it("deletes expired backups without daily backups, except one an off-host copy reads", async () => {
  configure("BACKUPS_SCHEDULE_ENABLED=false");
  reading = ["copied"];
  await expect(run()).resolves.toBe("idle");
  expect(create).not.toHaveBeenCalled();
  expect([kept("expired"), kept("copied"), kept("recent")]).toEqual([false, true, true]);
});

it("deletes expired backups after a failed daily backup and reports its failure", async () => {
  configure("BACKUPS_SCHEDULE_TIME=04:23");
  const failure = Error("disk full");
  create.mockImplementation(async () => {
    expect(kept("expired")).toBe(true);
    throw failure;
  });
  await expect(run()).rejects.toBe(failure);
  expect([kept("expired"), kept("recent")]).toEqual([false, true]);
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
  vi.mocked(listRunningServices).mockResolvedValueOnce(new Set());
  await expect(run()).resolves.toBe("busy");
  expect(kept("expired")).toBe(true);
});
