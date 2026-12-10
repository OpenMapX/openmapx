import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LEASE_STORE_FILE,
  LEASE_STORE_LOCK,
  leaseStoreDirectory,
} from "@openmapx/core/build-artifacts";
import { initializeErasureJournal } from "@openmapx/core/erasure-journal";
import { services as coreServices } from "@openmapx/core/server";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type BackupManifest,
  type BackupServiceComponent,
  readBackupManifest,
} from "../src/lib/backup-common";
import { restoreBackup } from "../src/lib/backup-restore";

vi.mock("execa", () => ({ execa: vi.fn() }));

// A file whose reads fail after it opened, as on a disk with read errors.
const unreadable = vi.hoisted(() => ({ inode: undefined as number | undefined }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    createReadStream: ((path, options) => {
      const descriptor = typeof options === "object" ? options?.fd : undefined;
      if (
        unreadable.inode !== undefined &&
        typeof descriptor === "number" &&
        actual.fstatSync(descriptor).ino === unreadable.inode
      )
        throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
      return actual.createReadStream(path, options);
    }) as typeof actual.createReadStream,
  };
});

const ERASURE_KEY = Buffer.from("0123456789abcdef0123456789abcdef");
const HELPER_IMAGE = `ghcr.io/openmapx/ops-agent@sha256:${"a".repeat(64)}`;
const MARKER_RESTORED_AT = "2026-12-10T06:30:00.123456Z";

let rootDir: string;
let infraDir: string;
let runningServices: string[];
let pgRestoreFails: boolean;
let sawStoreLockDuringRun: boolean;
let sawLeaseStoreDuringRun: boolean;

const POSTGIS_DUMP: BackupServiceComponent = {
  kind: "database",
  service: "postgis",
  volume: "openmapx-pgdata",
  file: "postgis__openmapx-pgdata.dump",
  sizeBytes: 0,
  sha256: "0".repeat(64),
  postgresUser: "postgres",
  postgresDb: "openmapx",
};

function tarVolume(service: string, volume: string): BackupServiceComponent {
  return {
    kind: "volume",
    service,
    volume,
    resolvedName: `openmapx_${volume}`,
    file: `${service}__${volume}.tar.gz`,
    sizeBytes: 0,
    sha256: "0".repeat(64),
  };
}

/** A scoped pre-update backup of the services `components` belong to. */
function writeBackup(
  backupId: string,
  components: BackupServiceComponent[],
  files: Record<string, string>,
): void {
  const dir = join(infraDir, "backups", backupId);
  mkdirSync(dir, { recursive: true });
  for (const [fileName, content] of Object.entries(files)) {
    writeFileSync(join(dir, fileName), content);
  }
  const createdAt = new Date().toISOString();
  const written = components.map((component) => {
    const content = files[component.file] ?? "";
    return {
      ...component,
      sizeBytes: Buffer.byteLength(content),
      sha256: createHash("sha256").update(content).digest("hex"),
    };
  });
  const manifest: BackupManifest = {
    formatVersion: 1,
    name: backupId,
    createdAt,
    expiresAt: coreServices.backupRetentionExpiry(createdAt, 30),
    scope: "services",
    labels: { "openmapx.purpose": "pre-update" },
    release: null,
    databaseMigration: null,
    keys: { secretsKey: "a".repeat(64), erasureJournalKey: "b".repeat(64) },
    services: [...new Set(components.map((component) => component.service))].map((id) => ({
      id,
      version: "1.0.0",
    })),
    components: written,
    foreignComponents: [],
    componentOrder: written.map((component) => component.file),
  };
  writeFileSync(join(dir, "manifest.json"), coreServices.serializeBackupManifest(manifest));
}

function running(services: string[]): void {
  runningServices = [...services];
}

function failPgRestore(): void {
  pgRestoreFails = true;
}

function composeStops(): string[] {
  const calls = vi.mocked(execa).mock.calls as unknown as Array<[string, string[]]>;
  const stopped: string[] = [];
  for (const [command, args] of calls) {
    if (command !== "docker") continue;
    const stopIndex = args.indexOf("stop");
    if (stopIndex >= 0 && typeof args[stopIndex + 1] === "string") {
      stopped.push(args[stopIndex + 1] as string);
    }
  }
  return stopped;
}

function composeStarts(): string[] {
  const calls = vi.mocked(execa).mock.calls as unknown as Array<[string, string[]]>;
  const started: string[] = [];
  for (const [command, args] of calls) {
    if (command !== "docker") continue;
    const startIndex = args.indexOf("start");
    if (startIndex >= 0 && typeof args[startIndex + 1] === "string") {
      started.push(args[startIndex + 1] as string);
    }
  }
  return started;
}

function sqlRun(): string[] {
  const calls = vi.mocked(execa).mock.calls as unknown as Array<
    [string, string[], { input?: unknown }?]
  >;
  const statements: string[] = [];
  for (const [command, args, options] of calls) {
    if (command !== "docker" || !args.includes("psql")) continue;
    if (typeof options?.input === "string") statements.push(options.input);
    const cIndex = args.indexOf("-c");
    if (cIndex >= 0 && typeof args[cIndex + 1] === "string") {
      statements.push(args[cIndex + 1] as string);
    }
  }
  return statements;
}

function leaseStorePaths(): [string, string] {
  const leaseDir = leaseStoreDirectory(infraDir);
  return [join(leaseDir, LEASE_STORE_FILE), join(leaseDir, LEASE_STORE_LOCK)];
}

function hasLeaseStoreArtifact(): boolean {
  return leaseStorePaths().some((path) => existsSync(path));
}

beforeEach(() => {
  delete process.env.OPENMAPX_ROOT_DIR;
  process.env.RETENTION_BACKUP_DAYS = "3650";
  process.env.OPENMAPX_LAUNCHER_IMAGE = HELPER_IMAGE;
  rootDir = mkdtempSync(join(tmpdir(), "openmapx-restore-core-"));
  infraDir = join(rootDir, "infra", "docker");
  writeFileSync(join(rootDir, "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(join(rootDir, "services"), { recursive: true });
  mkdirSync(join(infraDir, "backups"), { recursive: true });
  mkdirSync(join(infraDir, "data", "erasure"), { recursive: true, mode: 0o700 });
  initializeErasureJournal(
    join(infraDir, "data", "erasure", "journal.jsonl"),
    ERASURE_KEY,
    new Date("2000-01-01T00:00:00.000Z"),
  );
  mkdirSync(join(infraDir, "secrets"), { recursive: true });
  writeFileSync(
    join(infraDir, "secrets", "erasure-journal-key"),
    ERASURE_KEY.toString("base64url"),
    { mode: 0o444 },
  );

  writeBackup("pre-update-1", [POSTGIS_DUMP], { "postgis__openmapx-pgdata.dump": "dump" });

  runningServices = ["postgis"];
  pgRestoreFails = false;
  sawStoreLockDuringRun = false;
  sawLeaseStoreDuringRun = false;

  vi.mocked(execa).mockImplementation(((command: string, args: string[]) => {
    if (existsSync(coreServices.backupStoreLockPath(infraDir))) sawStoreLockDuringRun = true;
    if (hasLeaseStoreArtifact()) sawLeaseStoreDuringRun = true;

    if (command === "docker" && args.includes("ps")) {
      return Promise.resolve({
        exitCode: 0,
        stdout: runningServices.map((service) => JSON.stringify({ Service: service })).join("\n"),
        stderr: "",
      });
    }
    if (command === "docker" && args.some((arg) => arg.includes("rolcanlogin"))) {
      return Promise.resolve({
        exitCode: 0,
        stdout: "1 1 postgres\n0 1 openmapx_api\n",
        stderr: "",
      });
    }
    if (command === "docker" && args.includes("--section=data")) {
      return Promise.resolve({
        exitCode: 0,
        stdout: "5950; 0 21090 TABLE DATA public t openmapx_api\n",
        stderr: "",
      });
    }
    if (command === "docker" && args.some((arg) => arg.includes("FROM restore_replay_pending"))) {
      return Promise.resolve({
        exitCode: 0,
        stdout: `${JSON.stringify({ backup: "pre-update-1", restoredAt: MARKER_RESTORED_AT })}\n`,
        stderr: "",
      });
    }
    if (command === "docker" && args.includes("openmapx-restore") && pgRestoreFails) {
      return Promise.resolve({ exitCode: 1, stdout: "", stderr: "pg_restore failed" });
    }
    return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
  }) as never);
});

afterEach(() => {
  delete process.env.RETENTION_BACKUP_DAYS;
  delete process.env.OPENMAPX_LAUNCHER_IMAGE;
  delete process.env.OPENMAPX_ROOT_DIR;
  vi.mocked(execa).mockReset();
  rmSync(rootDir, { recursive: true, force: true });
});

describe("restoreBackup core", () => {
  it("leaves the database clients stopped after a successful restore with leaveStopped", async () => {
    running(["postgis", "api", "data-manager", "martin"]);
    await expect(
      restoreBackup(infraDir, {
        backupId: "pre-update-1",
        serviceIds: ["postgis"],
        stopRunning: true,
        leaveStopped: true,
      }),
    ).resolves.toEqual({ stopped: ["api", "data-manager", "martin"] });
    expect(composeStarts()).toEqual([]);
    expect(sqlRun()).toEqual(
      expect.arrayContaining([expect.stringContaining("restored from backup")]),
    );
  });

  it("restarts the clients without leaveStopped and reports nothing stopped", async () => {
    running(["postgis", "api", "data-manager", "martin"]);
    await expect(
      restoreBackup(infraDir, {
        backupId: "pre-update-1",
        serviceIds: ["postgis"],
        stopRunning: true,
        leaveStopped: false,
      }),
    ).resolves.toEqual({ stopped: [] });
    expect(composeStarts()).toEqual(["martin", "data-manager", "api"]);
  });

  it("restarts tar services while leaving database clients stopped with leaveStopped", async () => {
    writeBackup("pre-update-mixed", [POSTGIS_DUMP, tarVolume("timeline", "openmapx-files")], {
      "postgis__openmapx-pgdata.dump": "dump",
      "timeline__openmapx-files.tar.gz": "tar",
    });
    running(["postgis", "api", "data-manager", "martin", "timeline"]);

    await expect(
      restoreBackup(infraDir, {
        backupId: "pre-update-mixed",
        stopRunning: true,
        leaveStopped: true,
      }),
    ).resolves.toEqual({ stopped: ["api", "data-manager", "martin"] });
    expect(composeStarts()).toEqual(["timeline"]);
  });

  it("restores a volume with the pinned helper as root, without network or pull, from a read-only bind", async () => {
    writeBackup("with-volume", [tarVolume("timeline", "openmapx-files")], {
      "timeline__openmapx-files.tar.gz": "tar",
    });
    running(["timeline"]);
    await restoreBackup(infraDir, {
      backupId: "with-volume",
      stopRunning: true,
      leaveStopped: false,
    });
    const runs = vi
      .mocked(execa)
      .mock.calls.map(([, args]) => (args ?? []) as string[])
      .filter((args) => args[0] === "run");
    expect(runs).toHaveLength(1);
    expect(runs[0]?.slice(0, 15)).toEqual([
      "run",
      "--rm",
      "--init",
      "--pull=never",
      "--user",
      "0:0",
      "--network",
      "none",
      "--entrypoint",
      "sh",
      "-v",
      "openmapx_openmapx-files:/target",
      "-v",
      `${join(infraDir, "backups", "with-volume")}:/backup:ro`,
      HELPER_IMAGE,
    ]);
    expect(runs[0]?.[15]).toBe("-c");
    expect(runs[0]?.[16]).toBe(
      "cd /target && find . -mindepth 1 -delete && " +
        "tar --numeric-owner -xzf /backup/'timeline__openmapx-files.tar.gz' -C /target",
    );
    expect(runs[0]).toHaveLength(17);
    expect(runs[0]).not.toContain("alpine");
  });

  it("refuses a volume restore without a pinned helper image before stopping anything", async () => {
    delete process.env.OPENMAPX_LAUNCHER_IMAGE;
    writeBackup("unpinned", [tarVolume("timeline", "openmapx-files")], {
      "timeline__openmapx-files.tar.gz": "tar",
    });
    running(["timeline"]);
    await expect(
      restoreBackup(infraDir, { backupId: "unpinned", stopRunning: true, leaveStopped: false }),
    ).rejects.toThrow("No pinned helper image is available; render the stack first");
    expect(composeStops()).toEqual([]);
  });

  it("resolves no helper image for a database-only restore", async () => {
    delete process.env.OPENMAPX_LAUNCHER_IMAGE;
    running(["postgis"]);
    await expect(
      restoreBackup(infraDir, {
        backupId: "pre-update-1",
        serviceIds: ["postgis"],
        stopRunning: false,
        leaveStopped: false,
      }),
    ).resolves.toBeDefined();
  });

  it("restarts a service that is both a dependent client and a tar target with leaveStopped", async () => {
    writeBackup("pre-update-client-tar", [POSTGIS_DUMP, tarVolume("api", "openmapx-api-files")], {
      "postgis__openmapx-pgdata.dump": "dump",
      "api__openmapx-api-files.tar.gz": "tar",
    });
    running(["postgis", "api", "data-manager", "martin"]);

    await expect(
      restoreBackup(infraDir, {
        backupId: "pre-update-client-tar",
        stopRunning: true,
        leaveStopped: true,
      }),
    ).resolves.toEqual({ stopped: ["data-manager", "martin"] });
    expect(composeStarts()).toEqual(["api"]);
  });

  it("sets the replay marker in the scratch database before the swap and replays after onSwapped", async () => {
    running(["postgis", "api"]);
    let callsAtSwap = -1;
    await restoreBackup(infraDir, {
      backupId: "pre-update-1",
      serviceIds: ["postgis"],
      stopRunning: true,
      leaveStopped: false,
      onSwapped: (database) => {
        expect(database).toBe("openmapx");
        callsAtSwap = vi.mocked(execa).mock.calls.length;
      },
    });
    const calls = vi.mocked(execa).mock.calls as unknown as Array<
      [string, string[], { input?: string }?]
    >;
    const index = (match: (args: string[], input: string) => boolean) =>
      calls.findIndex(([, args, options]) => match(args, options?.input ?? ""));
    const marker = index((_args, input) => input.includes("INSERT INTO restore_replay_pending"));
    const swap = index((_args, input) => /RENAME TO/.test(input));
    const read = index((args) => args.some((arg) => arg.includes("FROM restore_replay_pending")));
    const close = index((_args, input) => input.includes("DELETE FROM restore_replay_pending"));
    expect(calls[marker]?.[1]).toEqual(
      expect.arrayContaining(["-U", "openmapx_api", "-d", "openmapx__restore"]),
    );
    expect(calls[marker]?.[2]?.input).toContain("\\bind 'pre-update-1' \\g");
    expect(marker).toBeGreaterThan(-1);
    expect(marker).toBeLessThan(swap);
    expect(swap).toBeLessThan(callsAtSwap);
    expect(read).toBeGreaterThanOrEqual(callsAtSwap);
    expect(close).toBeGreaterThan(read);
    expect(calls[close]?.[2]?.input).toContain(`'${MARKER_RESTORED_AT}'`);
    expect(composeStarts()).toEqual(["api"]);
  });

  it("sets no marker when the restored database is not the platform's", async () => {
    writeBackup("other-db", [{ ...POSTGIS_DUMP, postgresDb: "dawarich" }], {
      "postgis__openmapx-pgdata.dump": "dump",
    });
    running(["postgis"]);
    const onSwapped = vi.fn();
    await restoreBackup(infraDir, {
      backupId: "other-db",
      serviceIds: ["postgis"],
      stopRunning: true,
      leaveStopped: false,
      onSwapped,
    });
    expect(sqlRun().some((sql) => sql.includes("restore_replay_pending"))).toBe(false);
    expect(onSwapped).not.toHaveBeenCalled();
  });

  it("leaves the API and data-manager stopped when replay fails after the swap", async () => {
    running(["postgis", "api", "data-manager", "martin"]);
    const answer = vi.mocked(execa).getMockImplementation() as unknown as (
      command: string,
      args: string[],
      options?: object,
    ) => unknown;
    vi.mocked(execa).mockImplementation(((command: string, args: string[], options?: object) =>
      args.some((arg) => arg.includes('FROM "user"'))
        ? Promise.resolve({ exitCode: 2, stdout: "", stderr: "connection refused" })
        : answer(command, args, options)) as never);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        restoreBackup(infraDir, {
          backupId: "pre-update-1",
          serviceIds: ["postgis"],
          stopRunning: true,
          leaveStopped: false,
        }),
      ).rejects.toThrow("Unable to enumerate restored users");
    } finally {
      errorSpy.mockRestore();
    }
    expect(composeStarts()).toEqual(["martin"]);
    expect(sqlRun().some((sql) => sql.includes("DELETE FROM restore_replay_pending"))).toBe(false);
  });

  it("restarts nothing when the load fails with leaveStopped", async () => {
    running(["postgis", "api"]);
    failPgRestore();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        restoreBackup(infraDir, {
          backupId: "pre-update-1",
          serviceIds: ["postgis"],
          stopRunning: true,
          leaveStopped: true,
        }),
      ).rejects.toThrow();
    } finally {
      errorSpy.mockRestore();
    }
    expect(composeStops()).toEqual(["api"]);
    expect(composeStarts()).toEqual([]);
  });

  it("restarts stopped clients when the load fails without leaveStopped", async () => {
    running(["postgis", "api"]);
    failPgRestore();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        restoreBackup(infraDir, {
          backupId: "pre-update-1",
          serviceIds: ["postgis"],
          stopRunning: true,
          leaveStopped: false,
        }),
      ).rejects.toThrow();
    } finally {
      errorSpy.mockRestore();
    }
    expect(composeStops()).toEqual(["api"]);
    expect(composeStarts()).toEqual(["api"]);
  });

  it("acquires no lease and no store lock", async () => {
    running(["postgis", "api"]);
    await restoreBackup(infraDir, {
      backupId: "pre-update-1",
      serviceIds: ["postgis"],
      stopRunning: true,
      leaveStopped: true,
    });
    expect(sawLeaseStoreDuringRun).toBe(false);
    expect(sawStoreLockDuringRun).toBe(false);
    for (const path of leaseStorePaths()) {
      expect(existsSync(path)).toBe(false);
    }
    expect(existsSync(coreServices.backupStoreLockPath(infraDir))).toBe(false);
  });

  it("records the integrity a full restore checked", async () => {
    running(["postgis"]);
    await restoreBackup(infraDir, {
      backupId: "pre-update-1",
      stopRunning: true,
      leaveStopped: false,
    });
    const manifest = readBackupManifest(join(infraDir, "backups", "pre-update-1", "manifest.json"));
    expect(coreServices.readBackupChecks(infraDir).backups["pre-update-1"]).toEqual({
      components: coreServices.componentDigests(manifest),
      integrity: { at: expect.any(String), ok: true },
      restoreTest: null,
    });
  });

  it("records a failed integrity when a file changed, and changes nothing", async () => {
    running(["postgis", "api"]);
    writeFileSync(
      join(infraDir, "backups", "pre-update-1", "postgis__openmapx-pgdata.dump"),
      "DUMP",
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(
        restoreBackup(infraDir, {
          backupId: "pre-update-1",
          serviceIds: ["postgis"],
          stopRunning: true,
          leaveStopped: false,
        }),
      ).rejects.toThrow("Backup file digest changed");
    } finally {
      errorSpy.mockRestore();
    }
    expect(composeStops()).toEqual([]);
    expect(coreServices.readBackupChecks(infraDir).backups["pre-update-1"]?.integrity?.ok).toBe(
      false,
    );
  });

  describe("a full restore of a backup whose extension state it does not restore", () => {
    const STATE = "extension-state.tar.gz";

    function addExtensionState(backupId: string, contents: string): string {
      const directory = join(infraDir, "backups", backupId);
      writeFileSync(join(directory, STATE), contents);
      const manifest = readBackupManifest(join(directory, "manifest.json"));
      manifest.components.push({
        kind: "extension-state",
        file: STATE,
        sizeBytes: Buffer.byteLength(contents),
        sha256: createHash("sha256").update(contents).digest("hex"),
        extensions: [],
      });
      manifest.componentOrder.push(STATE);
      writeFileSync(
        join(directory, "manifest.json"),
        coreServices.serializeBackupManifest(manifest),
      );
      return join(directory, STATE);
    }

    async function restoreLoggingWarnings(): Promise<string[]> {
      const warnings: string[] = [];
      const errorSpy = vi.spyOn(console, "error").mockImplementation((message: unknown) => {
        warnings.push(String(message));
      });
      try {
        await restoreBackup(infraDir, {
          backupId: "pre-update-1",
          stopRunning: true,
          leaveStopped: false,
        });
      } finally {
        errorSpy.mockRestore();
      }
      return warnings;
    }

    afterEach(() => {
      unreadable.inode = undefined;
    });

    it("restores past a changed file there and records the failed integrity", async () => {
      running(["postgis"]);
      const state = addExtensionState("pre-update-1", "state");
      writeFileSync(state, "STATE");
      const warnings = await restoreLoggingWarnings();
      expect(warnings).toEqual([
        expect.stringContaining(`Backup integrity: ${STATE} has another digest`),
      ]);
      expect(coreServices.readBackupChecks(infraDir).backups["pre-update-1"]?.integrity?.ok).toBe(
        false,
      );
    });

    it("restores past a file there it cannot read and records the failed integrity", async () => {
      running(["postgis"]);
      const state = addExtensionState("pre-update-1", "state");
      unreadable.inode = statSync(state).ino;
      const warnings = await restoreLoggingWarnings();
      expect(warnings).toEqual([
        expect.stringContaining(`Backup integrity: ${STATE} could not be read: EIO`),
      ]);
      expect(coreServices.readBackupChecks(infraDir).backups["pre-update-1"]?.integrity?.ok).toBe(
        false,
      );
    });
  });

  it("records nothing after a restore of selected services, which checked only their files", async () => {
    running(["postgis"]);
    await restoreBackup(infraDir, {
      backupId: "pre-update-1",
      serviceIds: ["postgis"],
      stopRunning: true,
      leaveStopped: false,
    });
    expect(coreServices.readBackupChecks(infraDir).backups).toEqual({});
  });

  it("refuses an infra directory that is not the instance's", async () => {
    await expect(
      restoreBackup("/tmp/elsewhere", {
        backupId: "x",
        stopRunning: true,
        leaveStopped: false,
      }),
    ).rejects.toThrow("Restore needs the instance's infra/docker directory");
    await expect(
      restoreBackup(join(rootDir, "infra", "docker", "backups"), {
        backupId: "x",
        stopRunning: true,
        leaveStopped: false,
      }),
    ).rejects.toThrow("Restore needs the instance's infra/docker directory");
  });
});
