import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import type { BackupManifest } from "../src/lib/backup-common";
import { restoreBackup } from "../src/lib/backup-restore";

vi.mock("execa", () => ({ execa: vi.fn() }));

const ERASURE_KEY = Buffer.from("0123456789abcdef0123456789abcdef");

let rootDir: string;
let infraDir: string;
let runningServices: string[];
let pgRestoreFails: boolean;
let sawStoreLockDuringRun: boolean;
let sawLeaseStoreDuringRun: boolean;

function writeBackup(
  backupId: string,
  services: BackupManifest["services"],
  files: Record<string, string>,
): void {
  const dir = join(infraDir, "backups", backupId);
  mkdirSync(dir, { recursive: true });
  for (const [fileName, content] of Object.entries(files)) {
    writeFileSync(join(dir, fileName), content);
  }
  const normalizedServices = services.map((service) => ({
    ...service,
    volumes: service.volumes.map((volume) => {
      const content = files[volume.file] ?? "";
      return {
        ...volume,
        sizeBytes: Buffer.byteLength(content),
        sha256: createHash("sha256").update(content).digest("hex"),
      };
    }),
  }));
  const manifest: BackupManifest = {
    formatVersion: 1,
    name: backupId,
    createdAt: new Date().toISOString(),
    scope: "services",
    labels: { "openmapx.purpose": "pre-update" },
    release: null,
    databaseMigration: null,
    services: normalizedServices,
  };
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf-8");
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

  writeBackup(
    "pre-update-1",
    [
      {
        id: "postgis",
        version: "1.0.0",
        volumes: [
          {
            name: "openmapx-pgdata",
            mode: "pg_dump",
            file: "postgis__openmapx-pgdata.dump",
            sizeBytes: 0,
            sha256: "0".repeat(64),
            postgresUser: "postgres",
            postgresDb: "openmapx",
          },
        ],
      },
    ],
    { "postgis__openmapx-pgdata.dump": "dump" },
  );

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
    if (command === "docker" && args.includes("openmapx-restore") && pgRestoreFails) {
      return Promise.resolve({ exitCode: 1, stdout: "", stderr: "pg_restore failed" });
    }
    return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
  }) as never);
});

afterEach(() => {
  delete process.env.RETENTION_BACKUP_DAYS;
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
    writeBackup(
      "pre-update-mixed",
      [
        {
          id: "postgis",
          version: "1.0.0",
          volumes: [
            {
              name: "openmapx-pgdata",
              mode: "pg_dump",
              file: "postgis__openmapx-pgdata.dump",
              sizeBytes: 0,
              sha256: "0".repeat(64),
              postgresUser: "postgres",
              postgresDb: "openmapx",
            },
          ],
        },
        {
          id: "timeline",
          version: "1.0.0",
          volumes: [
            {
              name: "openmapx-files",
              mode: "tar",
              resolvedName: "openmapx_openmapx-files",
              file: "timeline__openmapx-files.tar.gz",
              sizeBytes: 0,
              sha256: "0".repeat(64),
            },
          ],
        },
      ],
      {
        "postgis__openmapx-pgdata.dump": "dump",
        "timeline__openmapx-files.tar.gz": "tar",
      },
    );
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

  it("restarts a service that is both a dependent client and a tar target with leaveStopped", async () => {
    writeBackup(
      "pre-update-client-tar",
      [
        {
          id: "postgis",
          version: "1.0.0",
          volumes: [
            {
              name: "openmapx-pgdata",
              mode: "pg_dump",
              file: "postgis__openmapx-pgdata.dump",
              sizeBytes: 0,
              sha256: "0".repeat(64),
              postgresUser: "postgres",
              postgresDb: "openmapx",
            },
          ],
        },
        {
          id: "api",
          version: "1.0.0",
          volumes: [
            {
              name: "openmapx-api-files",
              mode: "tar",
              resolvedName: "openmapx_openmapx-api-files",
              file: "api__openmapx-api-files.tar.gz",
              sizeBytes: 0,
              sha256: "0".repeat(64),
            },
          ],
        },
      ],
      {
        "postgis__openmapx-pgdata.dump": "dump",
        "api__openmapx-api-files.tar.gz": "tar",
      },
    );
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
