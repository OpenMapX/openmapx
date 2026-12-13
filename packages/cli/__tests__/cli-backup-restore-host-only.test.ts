import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { services } from "@openmapx/core/server";
import { Command } from "commander";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerBackupCommands } from "../src/commands/backup";
import { runsInAgent } from "../src/lib/agent-integrations";
import { restoreBackup } from "../src/lib/backup-restore";
import {
  RestoreTestBusyError,
  runRestoreTest,
  withRestoreTestLock,
} from "../src/lib/backup-restore-test";
import { withHostTargets } from "../src/lib/host-effect";
import { replayErasuresCommand } from "../src/lib/restore-replay";

// No Docker, no lease store and no database: the restore, the replay and the
// host lease are stand-ins, and any Docker call fails the test.
vi.mock("execa", () => ({
  execa: vi.fn(() => {
    throw Error("Docker was called");
  }),
}));
vi.mock("../src/lib/agent-integrations", async (original) => ({
  ...(await original<typeof import("../src/lib/agent-integrations")>()),
  runsInAgent: vi.fn(() => false),
}));
vi.mock("../src/lib/backup-restore", async (original) => ({
  ...(await original<typeof import("../src/lib/backup-restore")>()),
  restoreBackup: vi.fn(async () => ({ stopped: [] })),
}));
vi.mock("../src/lib/restore-replay", async (original) => ({
  ...(await original<typeof import("../src/lib/restore-replay")>()),
  replayErasuresCommand: vi.fn(async () => {}),
}));
vi.mock("../src/lib/host-effect", async (original) => ({
  ...(await original<typeof import("../src/lib/host-effect")>()),
  withHostTargets: vi.fn(async (_input: unknown, run: () => Promise<unknown>) => run()),
}));

const HOST_ONLY = "runs on the host only, never in the operations agent";

let root: string;
let infraDir: string;
let printed: string[];

function restoreTestLock(): string {
  return join(infraDir, services.BACKUP_RESTORE_TEST_LOCK_FILE);
}

function storeLock(): string {
  return services.backupStoreLockPath(infraDir);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-backup-restore-host-only-"));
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
  vi.mocked(runsInAgent).mockReturnValue(false);
  vi.mocked(restoreBackup).mockReset();
  vi.mocked(restoreBackup).mockResolvedValue({ stopped: [] });
  vi.mocked(replayErasuresCommand).mockClear();
  vi.mocked(withHostTargets).mockClear();
  vi.mocked(execa).mockClear();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function run(args: string[]): Promise<{ error: string | null }> {
  const program = new Command().exitOverride();
  registerBackupCommands(program);
  return program.parseAsync(["node", "openmapx", ...args]).then(
    () => ({ error: null }),
    (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
  );
}

/** A restore test as the host CLI or the agent starts it, with a Docker spy. */
function startRestoreTest(docker = vi.fn()) {
  return runRestoreTest({
    infraDir,
    backupId: "b1",
    runDocker: docker,
    signal: new AbortController().signal,
  });
}

describe("destructive backup commands inside the operations agent", () => {
  beforeEach(() => {
    // As the agent's fixed CLI runner starts them: inside the agent's lease
    // and its hold of the store lock, so no host fence would stop them.
    vi.mocked(runsInAgent).mockReturnValue(true);
    vi.stubEnv("OPENMAPX_CONTROL_EXECUTION", "{}");
    vi.stubEnv("OPENMAPX_BACKUP_STORE_LOCK_HELD", "1");
  });

  it("refuses backup restore before leases, locks or the restore", async () => {
    const result = await run(["backup", "restore", "weekly", "--stop-running"]);
    expect(result.error).toBe("exit:1");
    expect(printed.join("\n")).toContain(`openmapx backup restore ${HOST_ONLY}`);
    expect(withHostTargets).not.toHaveBeenCalled();
    expect(restoreBackup).not.toHaveBeenCalled();
    expect(execa).not.toHaveBeenCalled();
    expect(existsSync(restoreTestLock())).toBe(false);
    expect(existsSync(storeLock())).toBe(false);
  });

  it("refuses backup replay-erasures before it starts the database or replays", async () => {
    const result = await run(["backup", "replay-erasures"]);
    expect(result.error).toBe("exit:1");
    expect(printed.join("\n")).toContain(`openmapx backup replay-erasures ${HOST_ONLY}`);
    expect(replayErasuresCommand).not.toHaveBeenCalled();
    expect(withHostTargets).not.toHaveBeenCalled();
    expect(execa).not.toHaveBeenCalled();
  });

  it("refuses backup restore-instance before it reads the backup or calls Docker", async () => {
    const result = await run(["backup", "restore-instance", "weekly", "--yes"]);
    expect(result.error).toBe("exit:1");
    expect(printed.join("\n")).toContain(`openmapx backup restore-instance ${HOST_ONLY}`);
    // The backup does not exist: a command that looked would have said so.
    expect(printed.join("\n")).not.toMatch(/weekly/);
    expect(withHostTargets).not.toHaveBeenCalled();
    expect(execa).not.toHaveBeenCalled();
    expect(existsSync(join(infraDir, "state", "restore-instance.json"))).toBe(false);
  });
});

describe("backup restore on the host", () => {
  it("names the holder's container in both busy messages without advising a clear", async () => {
    // Keep this process's PID namespace so the lock check never needs Docker.
    const sample = join(infraDir, "sample.lock");
    const holder = await services.withRecoverableLock(
      sample,
      { purpose: "backup-restore", waitMs: 0 },
      () => services.readLockHolder(sample),
    );
    if (!holder?.pidNamespace) throw Error("The holder needs a PID namespace");
    const containerId = "ab19".repeat(16);
    mkdirSync(join(restoreTestLock(), ".."), { recursive: true });
    writeFileSync(restoreTestLock(), JSON.stringify({ ...holder, containerId }));
    const detail = `pid ${holder.pid} in container ab19ab19ab19, since ${new Date(holder.acquiredAt).toISOString()}`;
    const result = await run(["backup", "restore", "b1", "--stop-running"]);
    expect(result.error).toBe("exit:1");
    expect(printed.join("\n")).toContain(detail);
    expect(printed.join("\n")).not.toContain("control clear");
    await expect(withRestoreTestLock(infraDir, async () => "ran")).rejects.toThrow(detail);
    expect(withHostTargets).not.toHaveBeenCalled();
    expect(restoreBackup).not.toHaveBeenCalled();
    expect(execa).not.toHaveBeenCalled();
  });

  it("restores under the restore-test lock, its lease and the store lock, then releases them", async () => {
    const held: Record<string, boolean>[] = [];
    vi.mocked(withHostTargets).mockImplementationOnce(async (_input, effect) => {
      // Admission: the restore-test lock is already held when leases are taken.
      held.push({ restoreTest: existsSync(restoreTestLock()), store: existsSync(storeLock()) });
      return effect();
    });
    vi.mocked(restoreBackup).mockImplementationOnce(async () => {
      held.push({ restoreTest: existsSync(restoreTestLock()), store: existsSync(storeLock()) });
      return { stopped: [] };
    });
    const result = await run(["backup", "restore", "b1", "--stop-running"]);
    expect(result.error).toBeNull();
    expect(withHostTargets).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "backup.restore", targets: "all" }),
      expect.any(Function),
    );
    expect(vi.mocked(restoreBackup).mock.calls).toEqual([
      [infraDir, { backupId: "b1", serviceIds: undefined, stopRunning: true, leaveStopped: false }],
    ]);
    expect(held).toEqual([
      { restoreTest: true, store: false },
      { restoreTest: true, store: true },
    ]);
    expect(existsSync(restoreTestLock())).toBe(false);
    expect(existsSync(storeLock())).toBe(false);
  });

  it("refuses a restore test that starts while the restore runs, before it calls Docker", async () => {
    const docker = vi.fn();
    let competing: unknown;
    vi.mocked(restoreBackup).mockImplementationOnce(async () => {
      competing = await startRestoreTest(docker).catch((error: unknown) => error);
      return { stopped: [] };
    });
    expect((await run(["backup", "restore", "b1"])).error).toBeNull();
    expect(competing).toBeInstanceOf(RestoreTestBusyError);
    expect((competing as Error).message).toContain("A backup restore is running");
    expect((competing as Error).message).toContain(
      "https://docs.openmapx.org/administration/backup-and-restore/#if-a-restore-lock-remains",
    );
    expect((competing as Error).message).not.toContain("control clear");
    expect(docker).not.toHaveBeenCalled();
  });

  it("releases the restore-test lock when the restore fails", async () => {
    vi.mocked(restoreBackup).mockRejectedValueOnce(Error("pg_restore failed"));
    const result = await run(["backup", "restore", "b1"]);
    expect(result.error).toBe("exit:1");
    expect(printed.join("\n")).toContain("pg_restore failed");
    expect(existsSync(restoreTestLock())).toBe(false);
  });

  it("refuses while a restore test runs, before its lease, and leaves the test running", async () => {
    let result: { error: string | null } | undefined;
    let stillHeld = false;
    await withRestoreTestLock(infraDir, async () => {
      result = await run(["backup", "restore", "b1", "--stop-running"]);
      stillHeld = existsSync(restoreTestLock());
    });
    expect(result?.error).toBe("exit:1");
    expect(stillHeld).toBe(true);
    expect(withHostTargets).not.toHaveBeenCalled();
    expect(restoreBackup).not.toHaveBeenCalled();
    expect(existsSync(storeLock())).toBe(false);
    const output = printed.join("\n");
    expect(output).toContain("openmapx backup restore is refused: a restore test is running");
    expect(output).toContain("openmapx control status");
    expect(output).toContain("openmapx backup restore again");
    expect(output).toContain(
      "https://docs.openmapx.org/administration/backup-and-restore/#if-a-restore-lock-remains",
    );
    // Never stop the test or clear its lock from here.
    expect(output).not.toContain("control clear");
    expect(output).not.toContain("remove-test-leftovers");
  });

  it("holds the restore-test lock while it waits for the store, so a test refuses at once and nothing deadlocks", async () => {
    const docker = vi.fn();
    let restore!: Promise<{ error: string | null }>;
    let competing: unknown;
    let waitingHeld = false;
    await services.withBackupStoreLock(infraDir, async () => {
      restore = run(["backup", "restore", "b1"]);
      // The restore holds the restore-test lock and its lease, and waits for the store.
      await vi.waitFor(() => expect(withHostTargets).toHaveBeenCalledOnce());
      waitingHeld = existsSync(restoreTestLock());
      competing = await startRestoreTest(docker).catch((error: unknown) => error);
      expect(restoreBackup).not.toHaveBeenCalled();
    });
    expect(waitingHeld).toBe(true);
    expect(competing).toBeInstanceOf(RestoreTestBusyError);
    expect(docker).not.toHaveBeenCalled();
    expect((await restore).error).toBeNull();
    expect(restoreBackup).toHaveBeenCalledOnce();
    expect(existsSync(restoreTestLock())).toBe(false);
  });

  it("still runs backup replay-erasures on the host", async () => {
    expect((await run(["backup", "replay-erasures"])).error).toBeNull();
    expect(replayErasuresCommand).toHaveBeenCalledOnce();
  });
});
