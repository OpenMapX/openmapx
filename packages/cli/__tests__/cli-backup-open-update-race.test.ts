import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReleaseUpdateRecord } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerBackupCommands } from "../src/commands/backup";
import { restoreBackup } from "../src/lib/backup-restore";
import { withHostTargets } from "../src/lib/host-effect";
import { installOpenUpdateGuard } from "../src/lib/open-update-guard";
import { candidateOf, releaseWith } from "./helpers/release-helper-instance";

// Stand-ins for the restore and its lease: no Docker and no lease store. The
// restore stand-in records whether it ran inside the lease and the store lock.
const lease = vi.hoisted(() => ({ held: false, storeLocked: (): boolean => false }));
vi.mock("../src/lib/backup-restore", async (original) => ({
  ...(await original<typeof import("../src/lib/backup-restore")>()),
  restoreBackup: vi.fn(async () => {
    if (!lease.held || !lease.storeLocked()) throw Error("restored outside the lease or lock");
    return { stopped: [] };
  }),
}));
vi.mock("../src/lib/host-effect", async (original) => ({
  ...(await original<typeof import("../src/lib/host-effect")>()),
  withHostTargets: vi.fn(async (_input: unknown, run: () => Promise<unknown>) => {
    lease.held = true;
    try {
      return await run();
    } finally {
      lease.held = false;
    }
  }),
}));

const U = "3d0f7c2e-5b8a-4e1f-9c6d-2a7b8e9f0a1b";
const A1 = "8a2b4c6d-1e3f-4a5b-8c7d-9e0f1a2b3c4d";
const G0 = `cfg1_${"0".repeat(43)}`;
const BACKUP = "pre-update-0193";

let root: string;
let infraDir: string;
let printed: string[];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-backup-open-update-race-"));
  infraDir = join(root, "infra/docker");
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(join(infraDir, "backups"), { recursive: true, mode: 0o700 });
  vi.stubEnv("OPENMAPX_ROOT_DIR", root);
  printed = [];
  for (const stream of ["log", "error", "warn"] as const)
    vi.spyOn(console, stream).mockImplementation((line: string) => {
      printed.push(String(line));
    });
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw Error(`exit:${code}`);
  });
  vi.mocked(restoreBackup).mockClear();
  vi.mocked(withHostTargets).mockClear();
  lease.storeLocked = () => existsSync(services.backupStoreLockPath(infraDir));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function write(name: string, value: unknown) {
  services.writeReleaseRecordAtomically(
    join(services.releaseUpdateDirectory(infraDir, U), name),
    value,
  );
}

/** The records an update apply publishes while holding the store lock. */
function publishOpenUpdate(backupId: string | null = BACKUP) {
  const record: ReleaseUpdateRecord = {
    version: 1,
    updateId: U,
    apiJobId: null,
    maintenanceId: null,
    from: {
      releaseId: "v1.0.1",
      manifestDigest: `sha256:${"2".repeat(64)}`,
      ociDigest: null,
      revisionId: G0,
      agentImageId: `sha256:${"3".repeat(64)}`,
    },
    to: candidateOf(releaseWith({}, "v1.0.2")),
    backupId,
    createdAt: new Date().toISOString(),
  };
  write("update.json", record);
  write("attempt-1.json", {
    version: 1,
    updateId: U,
    attemptId: A1,
    mode: "apply",
    leaseId: randomUUID(),
    leaseChild: A1,
    deadlineAt: new Date(Date.now() + 86_400_000).toISOString(),
    launchedBy: "ops-agent",
    launcherContainerId: null,
  });
  write("progress.json", {
    version: 1,
    updateId: U,
    attemptId: A1,
    phase: "verifying",
    outcome: null,
    fingerprintBefore: null,
    committedRevisionId: null,
    failedService: null,
    message: null,
    services: [],
    updatedAt: new Date().toISOString(),
  });
}

function backupDir(name: string, age?: Date): string {
  const dir = join(infraDir, "backups", name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "partial.dump"), "dump", { mode: 0o600 });
  if (age) utimesSync(dir, age, age);
  return dir;
}

/**
 * Runs `args` as the installed CLI does, with the open-update guard, while
 * this test holds the backup store lock as an update apply does. Once the
 * command has passed the guard, `whileLocked` runs; the lock is then
 * released and the command finishes.
 */
async function runPastGuardWhileLocked(
  args: string[],
  whileLocked: () => void,
): Promise<{ error: string | null }> {
  const program = new Command().exitOverride();
  registerBackupCommands(program);
  installOpenUpdateGuard(program);
  let passedGuard!: () => void;
  const guardPassed = new Promise<void>((resolve) => {
    passedGuard = resolve;
  });
  program.hook("preAction", () => passedGuard());
  let run!: Promise<{ error: string | null }>;
  await services.withBackupStoreLock(infraDir, async () => {
    run = program.parseAsync(["node", "openmapx", ...args]).then(
      () => ({ error: null }),
      (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
    );
    await guardPassed;
    whileLocked();
  });
  return run;
}

it("defers the daily host timer under the lock for an open release update", async () => {
  const { runDueBackup } = await import("../src/lib/backup-schedule");
  writeFileSync(join(infraDir, ".env"), "BACKUPS_SCHEDULE_ENABLED=true", { mode: 0o600 });
  publishOpenUpdate();
  const host = {
    create: vi.fn(),
    discover: async () => [{ id: "postgis" }],
    remove: vi.fn(),
    restoreTest: vi.fn(),
  };
  await expect(runDueBackup(root, host)).resolves.toBe("busy");
  for (const effect of [host.create, host.remove, host.restoreTest])
    expect(effect).not.toHaveBeenCalled();
});

it("pauses the service watchdog for an open release update", async () => {
  const { recoverDueServices } = await import("../src/lib/service-recovery");
  writeFileSync(join(infraDir, ".env"), "", { mode: 0o600 });
  publishOpenUpdate();
  const docker = vi.fn();
  await expect(
    recoverDueServices(root, {
      docker,
      receipts: {} as never,
      services: async () => [{ id: "photon", dependsOn: [] }],
    }),
  ).resolves.toBe("busy");
  expect(docker).not.toHaveBeenCalled();
});

describe("backup commands that waited for the store lock while an update was prepared", () => {
  it.each([BACKUP, null])(
    "refuses create after the update publishes while it waits (rollback copy %s)",
    async (backupId) => {
      const result = await runPastGuardWhileLocked(["backup", "create", "--name", "daily"], () =>
        publishOpenUpdate(backupId),
      );
      expect(result.error).toBe("exit:1");
      const message = printed.join("\n");
      expect(message).toContain(`openmapx backup create is refused: update ${U}`);
      expect(message).toContain("openmapx update finish");
      expect(message.includes("openmapx update revert")).toBe(backupId !== null);
      expect(existsSync(join(infraDir, "backups", "daily"))).toBe(false);
      expect(lease.storeLocked()).toBe(false);
    },
  );

  it("keeps the backup an update published while delete waited", async () => {
    const dir = backupDir(BACKUP);
    const result = await runPastGuardWhileLocked(
      ["backup", "delete", BACKUP, "--yes"],
      publishOpenUpdate,
    );
    expect(result.error).toBe("exit:1");
    expect(existsSync(dir)).toBe(true);
    expect(printed.join("\n")).toMatch(`update ${U} to v1.0.2 is open`);
  });

  it("refuses delete when the update records became unreadable while it waited", async () => {
    const dir = backupDir(BACKUP);
    const result = await runPastGuardWhileLocked(["backup", "delete", BACKUP, "--yes"], () => {
      publishOpenUpdate();
      writeFileSync(join(services.releaseUpdateDirectory(infraDir, U), "update.json"), "{", {
        mode: 0o600,
      });
    });
    expect(result.error).toBe("exit:1");
    expect(existsSync(dir)).toBe(true);
    expect(printed.join("\n")).toMatch("the release update records cannot be read");
  });

  it("prunes nothing once an update published while prune waited", async () => {
    const expired = backupDir("expired", new Date("2020-01-01T00:00:00.000Z"));
    const kept = backupDir(BACKUP);
    const result = await runPastGuardWhileLocked(
      ["backup", "prune", "--retention-days", "30", "--yes"],
      publishOpenUpdate,
    );
    expect(result.error).toBe("exit:1");
    expect(existsSync(expired)).toBe(true);
    expect(existsSync(kept)).toBe(true);
    expect(printed.join("\n")).toMatch(`update ${U} to v1.0.2 is open`);
  });

  it("restores nothing once an update published while restore waited under its lease", async () => {
    backupDir(BACKUP);
    const result = await runPastGuardWhileLocked(
      ["backup", "restore", BACKUP, "--stop-running", "--yes"],
      publishOpenUpdate,
    );
    expect(result.error).toBe("exit:1");
    expect(withHostTargets).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "backup.restore", targets: "all" }),
      expect.any(Function),
    );
    expect(restoreBackup).not.toHaveBeenCalled();
    expect(printed.join("\n")).toMatch(
      `openmapx backup restore is refused: update ${U} to v1.0.2 is open`,
    );
  });

  it("refuses restore when the update records became unreadable while it waited", async () => {
    backupDir(BACKUP);
    const result = await runPastGuardWhileLocked(["backup", "restore", BACKUP, "--yes"], () => {
      publishOpenUpdate();
      writeFileSync(join(services.releaseUpdateDirectory(infraDir, U), "update.json"), "{", {
        mode: 0o600,
      });
    });
    expect(result.error).toBe("exit:1");
    expect(restoreBackup).not.toHaveBeenCalled();
    expect(printed.join("\n")).toMatch("the release update records cannot be read");
  });

  it("still restores, under its lease and the store lock, after waiting when no update was published", async () => {
    backupDir("b1");
    const result = await runPastGuardWhileLocked(
      ["backup", "restore", "b1", "--stop-running", "--yes"],
      () => {},
    );
    expect(result.error).toBeNull();
    expect(restoreBackup).toHaveBeenCalledOnce();
    expect(vi.mocked(restoreBackup).mock.calls[0]).toEqual([
      infraDir,
      { backupId: "b1", serviceIds: undefined, stopRunning: true, leaveStopped: false },
    ]);
  });

  it("still deletes and prunes after waiting when no update was published", async () => {
    const dir = backupDir("b1");
    expect(
      (await runPastGuardWhileLocked(["backup", "delete", "b1", "--yes"], () => {})).error,
    ).toBeNull();
    expect(existsSync(dir)).toBe(false);
    const expired = backupDir("expired", new Date("2020-01-01T00:00:00.000Z"));
    expect(
      (
        await runPastGuardWhileLocked(
          ["backup", "prune", "--retention-days", "30", "--yes"],
          () => {},
        )
      ).error,
    ).toBeNull();
    expect(existsSync(expired)).toBe(false);
  });
});
