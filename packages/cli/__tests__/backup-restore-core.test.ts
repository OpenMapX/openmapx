import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  LEASE_STORE_FILE,
  LEASE_STORE_LOCK,
  leaseStoreDirectory,
} from "@openmapx/core/build-artifacts";
import { initializeErasureJournal } from "@openmapx/core/erasure-journal";
import { services as coreServices } from "@openmapx/core/server";
import { instanceStorageRoots, measureStorage } from "@openmapx/core/storage";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type BackupManifest,
  type BackupServiceComponent,
  readBackupManifest,
} from "../src/lib/backup-common";
import { dropLeftoverPreviousDatabases, restoreBackup } from "../src/lib/backup-restore";
import { PROVIDER_POLICY_BASELINE } from "../src/lib/provider-baseline";
import { replayAndClose } from "../src/lib/restore-replay";
import {
  RESTORE_VOLUMES_SCRIPT,
  VOLUME_RESTORE_STARTED,
  VOLUMES_UNCHANGED_EXIT_CODE,
} from "../src/lib/volume-restore";

vi.mock("execa", () => ({ execa: vi.fn() }));
vi.mock("@openmapx/core/storage", async (original) => {
  const actual = await original<typeof import("@openmapx/core/storage")>();
  return { ...actual, measureStorage: vi.fn(actual.measureStorage) };
});
vi.mock("../src/lib/restore-replay", async (original) => {
  const actual = await original<typeof import("../src/lib/restore-replay")>();
  return { ...actual, replayAndClose: vi.fn(actual.replayAndClose) };
});

// A file whose reads fail after it opened, as on a disk with read errors.
const unreadable = vi.hoisted(() => ({ inode: undefined as number | undefined }));
// Whether the restore sees itself in a container, as the operations agent does.
const container = vi.hoisted(() => ({ inside: false }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: ((path) =>
      path === "/.dockerenv" || path === "/run/.containerenv"
        ? container.inside
        : actual.existsSync(path)) as typeof actual.existsSync,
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
const HELPER_IMAGE = `ghcr.io/openmapx/cli@sha256:${"a".repeat(64)}`;
const MARKER_RESTORED_AT = "2026-12-10T06:30:00.123456Z";
const GiB = 2 ** 30;

let rootDir: string;
let infraDir: string;
let runningServices: string[];
let pgRestoreFails: boolean;
/** What `docker compose config` prints of the stack. */
let stack: unknown;
/** The roles with a session in the live database. */
let connectedRoles: string;
/** The restored schemas that want to be told of a restore, and how they answer. */
let toldSchemas: string;
let toldAnswer: { exitCode: number; stdout: string; stderr: string };
/** Exit code of the helper that replaces a service's volumes. */
let volumeRestoreExit: number;
let volumeRestoreOutput: string;
let sawStoreLockDuringRun: boolean;
let sawLeaseStoreDuringRun: boolean;
/** What `docker info --format {{.Driver}}` prints. */
let dockerDriver: string;
/** What `docker info --format {{.DockerRootDir}}` prints. */
let dockerRootDir: string;
/** Whether the read of the live `installed_extension` fails. */
let installedReadFails: boolean;
/** The extension the live database says claimed a database role, if any. */
let roleClaimedBy: string;
/** The roles the server has, as `RESTORE_ROLES_QUERY` lists them. */
let serverRoles: string;
/** The data section of the archive, as `pg_restore --list` prints it. */
let dataListing: string;
/** `installed_extension` of the live platform database. */
let liveExtensions: Array<{ id: string; version: string }>;

const sha256Hex = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

/** The fingerprints of the live key files, as a backup of this instance records them. */
function liveKeys(): BackupManifest["keys"] {
  const secrets = join(infraDir, "secrets");
  return {
    secretsKey: sha256Hex(readFileSync(join(secrets, "secrets-key"))),
    erasureJournalKey: sha256Hex(readFileSync(join(secrets, "erasure-journal-key"))),
  };
}

function writeLiveKey(file: "secrets-key" | "erasure-journal-key", contents: string): void {
  const path = join(infraDir, "secrets", file);
  rmSync(path, { force: true });
  writeFileSync(path, contents, { mode: 0o444 });
}

/** A record of the operations agent for an installed extension's repository. */
function agentRecord(extensionId: string): void {
  const community = coreServices.hostStatePaths(infraDir).community;
  mkdirSync(community, { recursive: true, mode: 0o700 });
  const repository = sha256Hex(extensionId).slice(0, 16);
  writeFileSync(
    join(community, coreServices.communityRecordFileName(repository)),
    JSON.stringify({
      version: 1,
      repository,
      url: null,
      commit: null,
      extensionId,
      manifests: null,
      approvedGrants: {},
      pending: null,
    }),
    { mode: 0o600 },
  );
}

/** Adds an extension-state component listing `extensions` to a written backup. */
function backupExtensions(
  backupId: string,
  extensions: Array<{ id: string; version: string }>,
): void {
  const directory = join(infraDir, "backups", backupId);
  const contents = "state";
  writeFileSync(join(directory, coreServices.EXTENSION_STATE_FILE), contents);
  const manifest = readBackupManifest(join(directory, "manifest.json"));
  manifest.components.push({
    kind: "extension-state",
    file: coreServices.EXTENSION_STATE_FILE,
    sizeBytes: Buffer.byteLength(contents),
    sha256: sha256Hex(contents),
    extensions,
  });
  manifest.componentOrder.push(coreServices.EXTENSION_STATE_FILE);
  writeFileSync(join(directory, "manifest.json"), coreServices.serializeBackupManifest(manifest));
}

/** Makes the restore plan refuse an archive entry owned by `role`, which the server lacks. */
function plannerRefusesMissingRole(role: string): void {
  dataListing = `5950; 0 21090 TABLE DATA public t openmapx_api\n5951; 0 21091 TABLE DATA ext_demo t ${role}\n`;
}

function replayInput(): Parameters<typeof replayAndClose>[1] | undefined {
  return vi.mocked(replayAndClose).mock.calls.at(-1)?.[1];
}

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
  files: Record<string, string | Buffer>,
  options: { sizeBytes?: Record<string, number>; labels?: Record<string, string> } = {},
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
      sizeBytes: options.sizeBytes?.[component.file] ?? Buffer.byteLength(content),
      sha256: createHash("sha256").update(content).digest("hex"),
    };
  });
  const manifest: BackupManifest = {
    formatVersion: 1,
    instanceId: "4c1f3a52-8d0e-4b7a-9e21-6f5d8c3b2a10",
    name: backupId,
    createdAt,
    expiresAt: coreServices.backupRetentionExpiry(createdAt, 30),
    scope: "services",
    labels: { "openmapx.purpose": "pre-update", ...options.labels },
    release: null,
    databaseMigration: { tag: "0001_database_objects", when: PROVIDER_POLICY_BASELINE },
    keys: liveKeys(),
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
  mkdirSync(join(infraDir, "state", "api", "erasure"), { recursive: true, mode: 0o700 });
  initializeErasureJournal(
    join(infraDir, "state", "api", "erasure", "journal.jsonl"),
    ERASURE_KEY,
    new Date("2000-01-01T00:00:00.000Z"),
  );
  mkdirSync(join(infraDir, "secrets"), { recursive: true });
  writeFileSync(
    join(infraDir, "secrets", "erasure-journal-key"),
    ERASURE_KEY.toString("base64url"),
    { mode: 0o444 },
  );
  writeLiveKey("secrets-key", "live-secrets-key");

  writeBackup("pre-update-1", [POSTGIS_DUMP], { "postgis__openmapx-pgdata.dump": "dump" });

  runningServices = ["postgis"];
  pgRestoreFails = false;
  volumeRestoreExit = 0;
  volumeRestoreOutput = "";
  sawStoreLockDuringRun = false;
  sawLeaseStoreDuringRun = false;
  dockerDriver = "";
  dockerRootDir = "/var/lib/docker";
  installedReadFails = false;
  stack = {
    services: {
      postgis: {},
      api: { depends_on: { postgis: {} } },
      "data-manager": { environment: { DATABASE_URL: "postgresql://a@openmapx-postgis:5432/b" } },
      martin: { depends_on: { postgis: {} } },
      timeline: { environment: { NOTE: "openmapx-postgis-exporter is another service" } },
    },
  };
  connectedRoles = "";
  toldSchemas = "";
  toldAnswer = { exitCode: 0, stdout: "", stderr: "" };
  roleClaimedBy = "";
  container.inside = false;
  serverRoles = "1 1 postgres\n0 1 openmapx_api\n";
  dataListing = "5950; 0 21090 TABLE DATA public t openmapx_api\n";
  liveExtensions = [];
  vi.mocked(measureStorage).mockClear();
  vi.mocked(replayAndClose).mockClear();

  vi.mocked(execa).mockImplementation(((
    command: string,
    args: string[],
    options?: { input?: string },
  ) => {
    if (existsSync(coreServices.backupStoreLockPath(infraDir))) sawStoreLockDuringRun = true;
    if (hasLeaseStoreArtifact()) sawLeaseStoreDuringRun = true;

    if (command === "docker" && args[0] === "info") {
      const answer = args[2] === "{{.DockerRootDir}}" ? dockerRootDir : dockerDriver;
      return Promise.resolve({ exitCode: 0, stdout: `${answer}\n`, stderr: "" });
    }
    if (command === "docker" && args.includes("ps")) {
      return Promise.resolve({
        exitCode: 0,
        stdout: runningServices.map((service) => JSON.stringify({ Service: service })).join("\n"),
        stderr: "",
      });
    }
    if (command === "docker" && args.includes("config")) {
      return Promise.resolve({ exitCode: 0, stdout: JSON.stringify(stack), stderr: "" });
    }
    if (command === "docker" && args.some((arg) => arg.includes("pg_stat_activity"))) {
      // A session that ends late has ten seconds. Nobody waits for them here.
      if (vi.isFakeTimers()) vi.setSystemTime(Date.now() + 6_000);
      return Promise.resolve({ exitCode: 0, stdout: connectedRoles, stderr: "" });
    }
    if (command === "docker" && options?.input?.includes("after_restore")) {
      const answer = options.input.includes("pg_proc")
        ? { exitCode: 0, stdout: toldSchemas, stderr: "" }
        : toldAnswer;
      return Promise.resolve(answer);
    }
    if (command === "docker" && args.some((arg) => arg.includes("rolcanlogin"))) {
      return Promise.resolve({ exitCode: 0, stdout: serverRoles, stderr: "" });
    }
    if (command === "docker" && args.includes("--section=data")) {
      return Promise.resolve({ exitCode: 0, stdout: dataListing, stderr: "" });
    }
    const hex = (value: string) => Buffer.from(value, "utf8").toString("hex");
    if (command === "docker" && args.includes(coreServices.INSTALLED_EXTENSIONS_SQL)) {
      if (installedReadFails)
        return Promise.resolve({ exitCode: 1, stdout: "", stderr: "connection refused" });
      const extensions = liveExtensions
        .map(({ id, version }) => `${hex(id)}:${hex(version)}`)
        .join(",");
      return Promise.resolve({ exitCode: 0, stdout: `${extensions}\n`, stderr: "" });
    }
    if (command === "docker" && args.some((arg) => arg.includes("extension_name_claim"))) {
      return Promise.resolve({
        exitCode: 0,
        stdout: `${roleClaimedBy ? hex(roleClaimedBy) : ""}\n`,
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
    if (command === "docker" && args.includes(RESTORE_VOLUMES_SCRIPT) && volumeRestoreExit) {
      return Promise.resolve({
        exitCode: volumeRestoreExit,
        stdout: volumeRestoreOutput,
        stderr: "tar: no space",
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
    const docker = vi.mocked(execa).mock.calls.map(([, args]) => (args ?? []) as string[]);
    const runs = docker.filter((args) => args[0] === "run");
    expect(runs).toHaveLength(1);
    // The helper's presence is checked right before the run, which never pulls.
    expect(docker[docker.indexOf(runs[0] as string[]) - 1]).toEqual([
      "image",
      "inspect",
      HELPER_IMAGE,
    ]);
    expect(docker.some((args) => args[0] === "image" && args[1] === "pull")).toBe(false);
    expect(runs[0]?.slice(0, 17)).toEqual([
      "run",
      "--pull=never",
      "--rm",
      "--init",
      "--label",
      "openmapx.backup-restore=true",
      "--user",
      "0:0",
      "--network",
      "none",
      "--entrypoint",
      "sh",
      "-v",
      "openmapx_openmapx-files:/target/1",
      "-v",
      `${join(infraDir, "backups", "with-volume")}:/backup:ro`,
      HELPER_IMAGE,
    ]);
    expect(runs[0]?.slice(17)).toEqual([
      "-c",
      RESTORE_VOLUMES_SCRIPT,
      "restore-volumes",
      "timeline__openmapx-files.tar.gz",
    ]);
  });

  it("hands all volumes of a service to one helper, so they are replaced together", async () => {
    writeBackup(
      "two-volumes",
      [tarVolume("timeline", "openmapx-files"), tarVolume("timeline", "openmapx-imports")],
      {
        "timeline__openmapx-files.tar.gz": "tar",
        "timeline__openmapx-imports.tar.gz": "tar",
      },
    );
    running(["timeline"]);
    await restoreBackup(infraDir, {
      backupId: "two-volumes",
      stopRunning: true,
      leaveStopped: false,
    });
    const docker = vi.mocked(execa).mock.calls.map(([, args]) => (args ?? []) as string[]);
    const runs = docker.filter((args) => args[0] === "run");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toEqual(
      expect.arrayContaining([
        "openmapx_openmapx-files:/target/1",
        "openmapx_openmapx-imports:/target/2",
      ]),
    );
    expect(runs[0]?.slice(-2)).toEqual([
      "timeline__openmapx-files.tar.gz",
      "timeline__openmapx-imports.tar.gz",
    ]);
  });

  it.each([
    [
      "restarts a service whose volumes are unchanged",
      VOLUMES_UNCHANGED_EXIT_CODE,
      `${VOLUME_RESTORE_STARTED}\n`,
      ["timeline"],
    ],
    ["restarts a service whose restore helper never started", 125, "", ["timeline"]],
    [
      "leaves a service stopped whose volumes may be half replaced",
      1,
      `${VOLUME_RESTORE_STARTED}\n`,
      [],
    ],
    [
      "leaves a service stopped whose restore helper was lost",
      125,
      `${VOLUME_RESTORE_STARTED}\n`,
      [],
    ],
  ])("%s after a failed volume restore", async (_name, exitCode, output, started) => {
    writeBackup("with-volume", [tarVolume("timeline", "openmapx-files")], {
      "timeline__openmapx-files.tar.gz": "tar",
    });
    running(["timeline"]);
    volumeRestoreExit = exitCode;
    volumeRestoreOutput = output;
    const printed: string[] = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation((line: unknown) => {
      printed.push(String(line));
    });
    try {
      await expect(
        restoreBackup(infraDir, {
          backupId: "with-volume",
          stopRunning: true,
          leaveStopped: false,
        }),
      ).rejects.toThrow("openmapx_openmapx-files");
    } finally {
      errorSpy.mockRestore();
    }
    expect(composeStops()).toEqual(["timeline"]);
    expect(composeStarts()).toEqual(started);
    expect(printed.some((line) => line.includes("Leaving timeline stopped"))).toBe(
      started.length === 0,
    );
  });

  it("waits for a database server it had to start before it reads the backup", async () => {
    running([]);
    await restoreBackup(infraDir, {
      backupId: "pre-update-1",
      serviceIds: ["postgis"],
      stopRunning: false,
      leaveStopped: false,
    });
    const docker = vi.mocked(execa).mock.calls.map(([, args]) => (args ?? []) as string[]);
    const start = docker.findIndex((args) => args.includes("start") && args.includes("postgis"));
    const ready = docker.findIndex((args) => args.includes("pg_isready"));
    const plan = docker.findIndex((args) => args.includes("--section=data"));
    expect(start).toBeGreaterThan(-1);
    expect(ready).toBeGreaterThan(start);
    expect(plan).toBeGreaterThan(ready);
  });

  it("stops the database server again when it never becomes ready", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    running([]);
    const answer = vi.mocked(execa).getMockImplementation() as unknown as (
      ...args: unknown[]
    ) => Promise<object>;
    vi.mocked(execa).mockImplementation(((command: string, args: string[], options?: object) =>
      args.includes("pg_isready")
        ? Promise.resolve({ exitCode: 2, stdout: "", stderr: "" })
        : answer(command, args, options)) as never);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      let failure: Error | undefined;
      void restoreBackup(infraDir, {
        backupId: "pre-update-1",
        serviceIds: ["postgis"],
        stopRunning: false,
        leaveStopped: false,
      }).catch((error: Error) => {
        failure = error;
      });
      // Every file read of the preflight takes real turns between the retries.
      while (!failure) {
        await new Promise((resolve) => setImmediate(resolve));
        await vi.advanceTimersByTimeAsync(1_000);
      }
      expect(failure.message).toBe("PostgreSQL did not become ready (postgis)");
      expect(composeStarts()).toEqual(["postgis"]);
      expect(composeStops()).toEqual(["postgis"]);
    } finally {
      errorSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each([
    ["openmapx", "postgres"],
    ["sales$HOME", "admin$HOME"],
  ])(
    "refuses while an earlier restore's replaced %s exists, before stopping or loading anything",
    async (db, user) => {
      writeBackup("again", [{ ...POSTGIS_DUMP, postgresDb: db, postgresUser: user }], {
        "postgis__openmapx-pgdata.dump": "dump",
      });
      running(["postgis", "api"]);
      const docker = vi.mocked(execa).getMockImplementation();
      if (!docker) throw Error("missing mock");
      vi.mocked(execa).mockImplementation(((command: string, args: string[], options: unknown) =>
        args.some((arg) => arg.includes(`datname = '${db}__previous'`))
          ? Promise.resolve({ exitCode: 0, stdout: `${db}__previous\n`, stderr: "" })
          : Reflect.apply(docker, undefined, [command, args, options])) as never);
      const refusal = await restoreBackup(infraDir, {
        backupId: "again",
        serviceIds: ["postgis"],
        stopRunning: true,
        leaveStopped: false,
      }).then(
        () => "",
        (error: Error) => error.message,
      );
      expect(refusal).toContain("while postgis is running");
      // What the shell passes on when an operator pastes the printed command.
      const printed = /`(docker [^`]+)`/.exec(refusal)?.[1];
      const pasted = execFileSync("sh", ["-c", `docker() { printf '%s\\n' "$@"; }; ${printed}`]);
      expect(pasted.toString().trimEnd().split("\n")).toEqual([
        "exec",
        "openmapx-postgis",
        "dropdb",
        "--force",
        "-U",
        user,
        `${db}__previous`,
      ]);
      const calls = vi.mocked(execa).mock.calls.map(([, args]) => (args as string[]).join(" "));
      expect(calls.filter((call) => /\bstop\b|createdb|dropdb/.test(call))).toEqual([]);
    },
  );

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

  it("leaves a client stopped with leaveStopped although its volumes were restored too", async () => {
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
    ).resolves.toEqual({ stopped: ["api", "data-manager", "martin"] });
    expect(composeStarts()).toEqual([]);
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

  it("stops the services an extension or an overlay added, as the stack describes them", async () => {
    stack = {
      services: {
        postgis: { networks: { "openmapx-ext-postgis": null } },
        "demo-ingest": { networks: { "openmapx-ext-postgis": { aliases: ["demo-ingest"] } } },
        "demo-worker": { command: ["--db", "postgresql://demo@openmapx-postgis/openmapx"] },
        "demo-shell": { network_mode: "service:postgis" },
        "demo-viewer": { networks: { openmapx: null } },
      },
    };
    running(["postgis", "demo-ingest", "demo-worker", "demo-shell", "demo-viewer"]);
    const input = { backupId: "pre-update-1", serviceIds: ["postgis"], leaveStopped: false };
    await expect(restoreBackup(infraDir, { ...input, stopRunning: false })).rejects.toThrow(
      /must be stopped: demo-ingest, demo-worker, demo-shell\. Pass/,
    );
    await restoreBackup(infraDir, { ...input, stopRunning: true });
    expect(composeStops()).toEqual(["demo-ingest", "demo-worker", "demo-shell"]);
  });

  it("keeps idle overlay jobs that could reconnect by service name or alias stopped", async () => {
    stack = {
      services: {
        postgis: { networks: { openmapx: { aliases: ["geo"] }, "openmapx-ext-postgis": null } },
        poller: { networks: { openmapx: null }, environment: { PGHOST: "postgis" } },
        retry: { networks: { openmapx: null }, command: ["psql", "postgresql://geo/openmapx"] },
        viewer: { networks: { openmapx: null }, environment: { PGHOST: "other-postgis" } },
      },
    };
    running(["postgis", "poller", "retry", "viewer"]);
    await expect(
      restoreBackup(infraDir, {
        backupId: "pre-update-1",
        stopRunning: true,
        leaveStopped: true,
        onSwapped: () => {
          expect(composeStops()).toEqual(["poller", "retry"]);
        },
      }),
    ).resolves.toEqual({ stopped: ["poller", "retry"] });
    expect(composeStarts()).toEqual([]);
  });

  it("refuses without a change when it cannot read what the stack consists of", async () => {
    running(["postgis", "api"]);
    stack = "no stack";
    await expect(
      restoreBackup(infraDir, { backupId: "pre-update-1", stopRunning: true, leaveStopped: false }),
    ).rejects.toThrow("could not be read from Docker Compose");
    expect(composeStops()).toEqual([]);
  });

  it("replaces nothing while something the stack does not know is still connected", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      running(["postgis", "api"]);
      connectedRoles = "ext_demo\n";
      await expect(
        restoreBackup(infraDir, {
          backupId: "pre-update-1",
          stopRunning: true,
          leaveStopped: false,
        }),
      ).rejects.toThrow(/still connected to openmapx as ext_demo/);
    } finally {
      errorSpy.mockRestore();
      vi.useRealTimers();
    }
    expect(sqlRun().some((sql) => /RENAME TO/.test(sql))).toBe(false);
    expect(composeStarts()).toEqual(["api"]);
  });

  it("tells a restored schema of the restore before the swap and passes on what it asks", async () => {
    running(["postgis"]);
    toldSchemas = `${JSON.stringify({ schema: "conditions", role: "ext_demo" })}\n`;
    toldAnswer = { exitCode: 0, stdout: "Demo is held: repeat later denials\n", stderr: "" };
    const said: string[] = [];
    const spies = (["log", "warn", "error"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation((line) => void said.push(String(line))),
    );
    try {
      await restoreBackup(infraDir, {
        backupId: "pre-update-1",
        stopRunning: true,
        leaveStopped: false,
      });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    const calls = vi.mocked(execa).mock.calls as unknown as Array<
      [string, string[], { input?: string }?]
    >;
    const told = calls.findIndex(([, , options]) =>
      options?.input?.startsWith(`SELECT "conditions".after_restore('pre-update-1', '20`),
    );
    const swap = calls.findIndex(([, , options]) => /RENAME TO/.test(options?.input ?? ""));
    expect(told).toBeGreaterThan(-1);
    expect(told).toBeLessThan(swap);
    expect(calls[told]?.[1]).toEqual(
      expect.arrayContaining(["-U", "ext_demo", "-d", "openmapx__restore"]),
    );
    expect(said.join("\n")).toContain("Demo is held: repeat later denials");
  });

  it("replaces nothing when a restored schema cannot be told of the restore", async () => {
    running(["postgis", "api"]);
    toldSchemas = `${JSON.stringify({ schema: "conditions", role: "ext_demo" })}\n`;
    toldAnswer = { exitCode: 3, stdout: "", stderr: "ERROR: cannot hold" };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        restoreBackup(infraDir, {
          backupId: "pre-update-1",
          stopRunning: true,
          leaveStopped: false,
        }),
      ).rejects.toThrow(/telling the schema conditions of the restore failed: ERROR: cannot hold/);
    } finally {
      errorSpy.mockRestore();
    }
    expect(sqlRun().some((sql) => /RENAME TO/.test(sql))).toBe(false);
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

  it("leaves every client stopped when replay fails after the swap", async () => {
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
    expect(composeStarts()).toEqual([]);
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
        expect.stringContaining("Free space on the Docker filesystem could not be measured"),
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
        expect.stringContaining("Free space on the Docker filesystem could not be measured"),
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

  describe("a host update's pre-update backup, whose dump holds that update's prepared fence", () => {
    const UPDATE = "5b1e2c3d-4f5a-4b6c-8d7e-9f0a1b2c3d4e";
    const OTHER = "6c2f3d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
    const BACKUP = `pre-update-${UPDATE}`;
    /** The script that drops update `id`'s inert fence from the scratch database. */
    const dropScript = (id: string) =>
      [
        "SELECT to_regclass('data_manager.configuration_fence') IS NOT NULL AS openmapx_fence_table \\gset",
        "\\if :openmapx_fence_table",
        `DELETE FROM data_manager.configuration_fence WHERE status = 'prepared' AND maintenance_id = $1::uuid AND candidate_id = $1::uuid AND input->'ownerPrepare'->>'executor' = 'host-cli' AND input->'ownerPrepare'->>'principal' = 'host-cli' \\bind '${id}' \\g`,
        "\\endif",
        "",
      ].join("\n");
    const calls = () =>
      vi.mocked(execa).mock.calls as unknown as Array<[string, string[], { input?: string }?]>;
    const fenceDrops = () =>
      calls().filter(([, , options]) =>
        (options?.input ?? "").includes("data_manager.configuration_fence"),
      );

    function writePreUpdate(name: string, labels: Record<string, string>, postgresDb = "openmapx") {
      writeBackup(
        name,
        [
          {
            ...(POSTGIS_DUMP as Extract<BackupServiceComponent, { kind: "database" }>),
            postgresDb,
          },
        ],
        { "postgis__openmapx-pgdata.dump": "dump" },
        { labels },
      );
    }

    const restore = (backupId: string, input: { hostRevertUpdateId?: string } = {}) =>
      restoreBackup(infraDir, {
        backupId,
        serviceIds: ["postgis"],
        stopRunning: true,
        leaveStopped: false,
        ...input,
      });

    beforeEach(() => {
      writePreUpdate(BACKUP, { "openmapx.job": UPDATE });
      running(["postgis", "api", "data-manager"]);
    });

    it("drops that fence from the restored database as the API's role, before its marker and the swap", async () => {
      await restore(BACKUP);
      const all = calls();
      const drops = fenceDrops();
      expect(drops).toHaveLength(1);
      const [, args, options] = drops[0] ?? [];
      expect(options?.input).toBe(dropScript(UPDATE));
      expect(args).toEqual(
        expect.arrayContaining(["psql", "-X", "-U", "openmapx_api", "-d", "openmapx__restore"]),
      );
      expect(args).toEqual(expect.arrayContaining(["-v", "ON_ERROR_STOP=1"]));
      const drop = all.indexOf(drops[0] as (typeof all)[number]);
      const marker = all.findIndex(([, , o]) =>
        (o?.input ?? "").includes("INSERT INTO restore_replay_pending"),
      );
      const swap = all.findIndex(([, , o]) => /RENAME TO/.test(o?.input ?? ""));
      expect(drop).toBeGreaterThan(-1);
      expect(drop).toBeLessThan(marker);
      expect(marker).toBeLessThan(swap);
    });

    it("drops it from a renamed or imported copy, which keeps the backup's labels", async () => {
      writePreUpdate("imported-copy", { "openmapx.job": UPDATE });
      await restore("imported-copy");
      expect(fenceDrops().map(([, , options]) => options?.input)).toEqual([dropScript(UPDATE)]);
    });

    it("keeps that fence when the release helper reverts that update", async () => {
      await restore(BACKUP, { hostRevertUpdateId: UPDATE });
      expect(fenceDrops()).toEqual([]);
      expect(sqlRun().some((sql) => sql.includes("INSERT INTO restore_replay_pending"))).toBe(true);
    });

    it("drops it when the revert is of another update", async () => {
      await restore(BACKUP, { hostRevertUpdateId: OTHER });
      expect(fenceDrops().map(([, , options]) => options?.input)).toEqual([dropScript(UPDATE)]);
    });

    it.each<[string, Record<string, string>]>([
      ["names no job", {}],
      ["names a job that is no update id", { "openmapx.job": "0193" }],
      ["names an update id in capitals", { "openmapx.job": UPDATE.toUpperCase() }],
      ["is not labelled pre-update", { "openmapx.purpose": "manual", "openmapx.job": UPDATE }],
    ])("drops nothing from a backup that %s", async (_name, labels) => {
      writePreUpdate("labelled", labels);
      await restore("labelled");
      expect(fenceDrops()).toEqual([]);
    });

    it("drops nothing from a database other than the platform's", async () => {
      writePreUpdate("other-db", { "openmapx.job": UPDATE }, "dawarich");
      await restore("other-db");
      expect(fenceDrops()).toEqual([]);
    });

    it("refuses a revert id that is not a lowercase UUID before anything stops", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await expect(restore(BACKUP, { hostRevertUpdateId: "1; DROP TABLE x" })).rejects.toThrow(
          "The reverted host update id must be a lowercase UUID",
        );
      } finally {
        errorSpy.mockRestore();
      }
      expect(composeStops()).toEqual([]);
      expect(fenceDrops()).toEqual([]);
    });

    it("keeps the live database and restarts its clients when the drop fails", async () => {
      const answer = vi.mocked(execa).getMockImplementation() as unknown as (
        command: string,
        args: string[],
        options?: { input?: string },
      ) => unknown;
      vi.mocked(execa).mockImplementation(((
        command: string,
        args: string[],
        options?: { input?: string },
      ) =>
        (options?.input ?? "").includes("data_manager.configuration_fence")
          ? Promise.resolve({ exitCode: 3, stdout: "", stderr: "permission denied" })
          : answer(command, args, options)) as never);
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await expect(restore(BACKUP)).rejects.toThrow(
          `Dropping the prepared fence of host update ${UPDATE} from the restored database failed: permission denied`,
        );
      } finally {
        errorSpy.mockRestore();
      }
      expect(sqlRun().some((sql) => /RENAME TO/.test(sql))).toBe(false);
      expect(sqlRun().some((sql) => sql.includes("INSERT INTO restore_replay_pending"))).toBe(
        false,
      );
      expect(composeStarts()).toEqual(["data-manager", "api"]);
    });
  });

  describe("before anything stops", () => {
    const restoreDump = (backupId = "pre-update-1") =>
      restoreBackup(infraDir, {
        backupId,
        serviceIds: ["postgis"],
        stopRunning: true,
        leaveStopped: false,
      });

    async function refusal(backupId?: string): Promise<string> {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await restoreDump(backupId);
      } catch (error) {
        return (error as Error).message;
      } finally {
        errorSpy.mockRestore();
      }
      throw new Error("The restore was not refused");
    }

    it.each([
      ["secrets-key", "other"],
      ["erasure-journal-key", ERASURE_KEY.toString("base64")],
    ] as const)(
      "refuses a backup of another key set (%s) before stopping anything",
      async (file, contents) => {
        running(["postgis", "api", "data-manager", "martin"]);
        writeLiveKey(file, contents);
        const message = await refusal();
        expect(message).toBe(
          "This backup belongs to another key set; use restore-instance on a fresh host",
        );
        expect(composeStops()).toEqual([]);
        expect(composeStarts()).toEqual([]);
      },
    );

    /** A measurement holding one 100 GiB filesystem with `freeBytes` free, or none. */
    const measured = (
      filesystem: { id: "docker" | "data"; freeBytes: number; sharedWith?: Array<"docker"> } | null,
    ) => ({
      measuredAt: new Date().toISOString(),
      filesystems: filesystem
        ? [
            {
              id: filesystem.id,
              totalBytes: 100 * GiB,
              freeBytes: filesystem.freeBytes,
              totalInodes: null,
              freeInodes: null,
              sharedWith: filesystem.sharedWith ?? [],
              level: "ok" as const,
            },
          ]
        : [],
    });

    const largeDump = () =>
      writeBackup(
        "large",
        [POSTGIS_DUMP],
        { "postgis__openmapx-pgdata.dump": "dump" },
        { sizeBytes: { "postgis__openmapx-pgdata.dump": 2 * GiB } },
      );

    it("measures Docker's own root directory where the host CLI sees it", async () => {
      running(["postgis", "api"]);
      dockerDriver = "overlay2";
      dockerRootDir = "/srv/docker";
      vi.mocked(measureStorage).mockResolvedValueOnce(
        measured({ id: "docker", freeBytes: 8 * GiB }),
      );
      largeDump();
      expect(await refusal("large")).toBe(
        "Not enough free space to restore: 8.00 GB free on the Docker filesystem, about 6.00 GB needed",
      );
      expect(vi.mocked(measureStorage).mock.calls).toEqual([[{ docker: "/srv/docker" }]]);
      expect(composeStops()).toEqual([]);
      expect(composeStarts()).toEqual([]);
    });

    it("refuses inside a container when its root would leave docker critical, found through a shared filesystem", async () => {
      running(["postgis", "api"]);
      dockerDriver = "overlay2";
      container.inside = true;
      vi.mocked(measureStorage)
        .mockResolvedValueOnce(measured(null))
        .mockResolvedValueOnce(
          measured({ id: "data", freeBytes: 8 * GiB, sharedWith: ["docker"] }),
        );
      largeDump();
      expect(await refusal("large")).toBe(
        "Not enough free space to restore: 8.00 GB free on the Docker filesystem, about 6.00 GB needed",
      );
      expect(vi.mocked(measureStorage)).toHaveBeenLastCalledWith(
        instanceStorageRoots(infraDir, "overlay2"),
      );
      expect(composeStops()).toEqual([]);
      expect(composeStarts()).toEqual([]);
    });

    it("prints the note on a host that cannot see Docker's root directory, never measuring its own root", async () => {
      running(["postgis"]);
      dockerDriver = "overlay2";
      vi.mocked(measureStorage).mockResolvedValueOnce(measured(null));
      const printed: string[] = [];
      const errorSpy = vi.spyOn(console, "error").mockImplementation((line: unknown) => {
        printed.push(String(line));
      });
      try {
        await expect(restoreDump()).resolves.toEqual({ stopped: [] });
      } finally {
        errorSpy.mockRestore();
      }
      expect(printed).toEqual([
        expect.stringContaining("Free space on the Docker filesystem could not be measured"),
      ]);
      expect(vi.mocked(measureStorage).mock.calls).toEqual([[{ docker: "/var/lib/docker" }]]);
    });

    it("restores when the Docker filesystem keeps its reserve", async () => {
      running(["postgis"]);
      dockerDriver = "overlay2";
      vi.mocked(measureStorage).mockResolvedValueOnce(
        measured({ id: "docker", freeBytes: 50 * GiB }),
      );
      await expect(restoreDump()).resolves.toEqual({ stopped: [] });
    });

    it("skips the space check with a note when the driver cannot be measured", async () => {
      running(["postgis"]);
      dockerDriver = "zfs";
      const printed: string[] = [];
      const errorSpy = vi.spyOn(console, "error").mockImplementation((line: unknown) => {
        printed.push(String(line));
      });
      try {
        await expect(restoreDump()).resolves.toEqual({ stopped: [] });
      } finally {
        errorSpy.mockRestore();
      }
      expect(printed).toEqual([
        expect.stringContaining("Free space on the Docker filesystem could not be measured"),
      ]);
      expect(vi.mocked(measureStorage)).not.toHaveBeenCalled();
    });

    it("counts what a volume archive unpacks to, since the old contents stay until then", async () => {
      running(["timeline"]);
      dockerDriver = "overlay2";
      const almostFull = measured({ id: "docker", freeBytes: 3 * GiB + 2 ** 20 });
      vi.mocked(measureStorage).mockResolvedValueOnce(almostFull).mockResolvedValueOnce(almostFull);
      const archive = gzipSync(Buffer.alloc(3 * 2 ** 20));
      expect(archive.length).toBeLessThan(2 ** 14);
      writeBackup("with-volume", [tarVolume("timeline", "openmapx-files")], {
        "timeline__openmapx-files.tar.gz": archive,
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await expect(
          restoreBackup(infraDir, {
            backupId: "with-volume",
            stopRunning: true,
            leaveStopped: false,
          }),
        ).rejects.toThrow(
          "Not enough free space to restore: 3.00 GB free on the Docker filesystem, about 3.0 MB needed",
        );
      } finally {
        errorSpy.mockRestore();
      }
      expect(composeStops()).toEqual([]);
    });

    it("deletes the copy an interrupted restore unpacked before it refuses for lack of space", async () => {
      running(["timeline"]);
      dockerDriver = "overlay2";
      vi.mocked(measureStorage)
        .mockResolvedValueOnce(measured({ id: "docker", freeBytes: 1 * GiB }))
        .mockResolvedValueOnce(measured({ id: "docker", freeBytes: 50 * GiB }));
      const answer = vi.mocked(execa).getMockImplementation() as unknown as (
        ...args: unknown[]
      ) => Promise<unknown>;
      vi.mocked(execa).mockImplementation(((command: string, args: string[]) =>
        args[0] === "volume"
          ? Promise.resolve({ exitCode: 0, stdout: "openmapx_openmapx-files\nother\n" })
          : answer(command, args)) as never);
      writeBackup(
        "with-volumes",
        [tarVolume("timeline", "openmapx-files"), tarVolume("timeline", "openmapx-imports")],
        {
          "timeline__openmapx-files.tar.gz": gzipSync(Buffer.alloc(2 ** 20)),
          "timeline__openmapx-imports.tar.gz": gzipSync(Buffer.alloc(2 ** 20)),
        },
      );

      await restoreBackup(infraDir, {
        backupId: "with-volumes",
        stopRunning: true,
        leaveStopped: false,
      });

      const docker = vi.mocked(execa).mock.calls.map(([, args]) => (args ?? []) as string[]);
      const [discard, restore, ...more] = docker.filter((args) => args[0] === "run");
      expect(more).toEqual([]);
      expect(restore).toContain(RESTORE_VOLUMES_SCRIPT);
      // Mounting a volume that does not exist would create it.
      expect(discard?.filter((arg) => arg.includes(":/"))).toEqual([
        "openmapx_openmapx-files:/target/1",
      ]);
      expect(discard?.at(-1)).toContain('rm -rf "$volume/.openmapx-restore"');
    });

    it("names a missing extension instead of the role", async () => {
      running(["postgis", "api"]);
      plannerRefusesMissingRole("demo_writer");
      backupExtensions("pre-update-1", [{ id: "demo-ext", version: "1.0.0" }]);
      expect(await refusal()).toBe(
        "This backup contains data of demo-ext 1.0.0, which is not installed. Install it again, then restore.",
      );
      expect(composeStops()).toEqual([]);
    });

    it("names the extension of a backup labelled with it, which records no version", async () => {
      running(["postgis", "api"]);
      plannerRefusesMissingRole("demo_writer");
      writeBackup(
        "pre-extension-update",
        [POSTGIS_DUMP],
        { "postgis__openmapx-pgdata.dump": "dump" },
        { labels: { "openmapx.extension": "demo-ext" } },
      );
      expect(await refusal("pre-extension-update")).toBe(
        "This backup contains data of demo-ext, which is not installed. Install it again, then restore.",
      );
      expect(composeStops()).toEqual([]);
    });

    it("keeps the role refusal when every extension of the backup is installed", async () => {
      running(["postgis", "api"]);
      plannerRefusesMissingRole("demo_writer");
      backupExtensions("pre-update-1", [{ id: "demo-ext", version: "1.0.0" }]);
      agentRecord("demo-ext");
      liveExtensions = [{ id: "demo-ext", version: "1.0.0" }];
      expect(await refusal()).toBe(
        "The backup has an entry owned by demo_writer, a role this server lacks",
      );
      expect(composeStops()).toEqual([]);
    });

    it("reports extension drift in the restored item", async () => {
      running(["postgis"]);
      backupExtensions("pre-update-1", [
        { id: "demo-ext", version: "1.0.0" },
        { id: "gone-ext", version: "2.0.0" },
        { id: "same-ext", version: "3.0.0" },
      ]);
      agentRecord("demo-ext");
      agentRecord("same-ext");
      agentRecord("new-ext");
      liveExtensions = [
        { id: "demo-ext", version: "1.1.0" },
        { id: "new-ext", version: "0.1.0" },
        { id: "same-ext", version: "3.0.0" },
      ];
      await restoreDump();
      expect(replayInput()?.extensionDrift).toEqual([
        "demo-ext 1.0.0 → 1.1.0",
        "gone-ext 2.0.0 → not installed",
        "new-ext not in the backup → 0.1.0",
      ]);
      expect(sqlRun()).toEqual(
        expect.arrayContaining([expect.stringContaining("demo-ext 1.0.0 → 1.1.0")]),
      );
    });

    it("reports no drift for a backup without an extension list", async () => {
      running(["postgis"]);
      agentRecord("demo-ext");
      liveExtensions = [{ id: "demo-ext", version: "1.1.0" }];
      await restoreDump();
      expect(replayInput()?.extensionDrift).toEqual([]);
      expect(sqlRun()).not.toContain(coreServices.INSTALLED_EXTENSIONS_SQL);
    });

    it("reads only installed_extension, as the superuser searching the catalogs", async () => {
      running(["postgis"]);
      backupExtensions("pre-update-1", [{ id: "demo-ext", version: "1.0.0" }]);
      await restoreDump();
      const calls = vi.mocked(execa).mock.calls as unknown as Array<[string, string[]]>;
      const read = calls.find(([, args]) => args.includes(coreServices.INSTALLED_EXTENSIONS_SQL));
      expect(read?.[1]).toEqual(
        expect.arrayContaining([
          `PGOPTIONS=${coreServices.SUPERUSER_PGOPTIONS}`,
          "postgis",
          "-U",
          "postgres",
          "-d",
          "openmapx",
        ]),
      );
      expect(coreServices.INSTALLED_EXTENSIONS_SQL).not.toContain("drizzle");
    });

    it("restores past a live database whose extensions cannot be read, saying so", async () => {
      running(["postgis", "api"]);
      backupExtensions("pre-update-1", [{ id: "demo-ext", version: "1.0.0" }]);
      installedReadFails = true;
      const printed: string[] = [];
      const errorSpy = vi.spyOn(console, "error").mockImplementation((line: unknown) => {
        printed.push(String(line));
      });
      try {
        await expect(restoreDump()).resolves.toEqual({ stopped: [] });
      } finally {
        errorSpy.mockRestore();
      }
      expect(printed).toEqual(
        expect.arrayContaining([expect.stringContaining("installed extensions could not be read")]),
      );
      expect(replayInput()?.extensionDrift).toEqual([
        "installed extension versions could not be read",
      ]);
    });

    it("names the extension that claimed the missing role", async () => {
      running(["postgis", "api"]);
      plannerRefusesMissingRole("demo_writer");
      backupExtensions("pre-update-1", [
        { id: "alpha-ext", version: "1.0.0" },
        { id: "demo-ext", version: "2.0.0" },
      ]);
      roleClaimedBy = "demo-ext";
      expect(await refusal()).toBe(
        "This backup contains data of demo-ext 2.0.0, which is not installed. Install it again, then restore.",
      );
      expect(sqlRun()).toEqual(
        expect.arrayContaining([expect.stringContaining("name = ''demo_writer''")]),
      );
    });

    it("keeps the role refusal when the claimant of the role is installed", async () => {
      running(["postgis", "api"]);
      plannerRefusesMissingRole("demo_writer");
      backupExtensions("pre-update-1", [
        { id: "alpha-ext", version: "1.0.0" },
        { id: "demo-ext", version: "2.0.0" },
      ]);
      agentRecord("demo-ext");
      roleClaimedBy = "demo-ext";
      expect(await refusal()).toBe(
        "The backup has an entry owned by demo_writer, a role this server lacks",
      );
    });

    it("keeps the role refusal when an agent record cannot be read", async () => {
      running(["postgis", "api"]);
      plannerRefusesMissingRole("demo_writer");
      backupExtensions("pre-update-1", [{ id: "demo-ext", version: "1.0.0" }]);
      agentRecord("demo-ext");
      const community = coreServices.hostStatePaths(infraDir).community;
      for (const name of readdirSync(community)) chmodSync(join(community, name), 0o666);
      expect(await refusal()).toBe(
        "The backup has an entry owned by demo_writer, a role this server lacks",
      );
    });
  });

  it("refuses an infra directory that is not the instance's", async () => {
    await expect(
      restoreBackup(join(rootDir, "elsewhere"), {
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

describe("dropLeftoverPreviousDatabases", () => {
  function dropCalls(): Array<{ args: string[]; input?: string }> {
    const calls = vi.mocked(execa).mock.calls as unknown as Array<
      [string, string[], { input?: string }?]
    >;
    return calls
      .filter(([, args, options]) => args.includes("psql") && options?.input?.includes("DROP"))
      .map(([, args, options]) => ({ args, input: options?.input }));
  }

  it("drops a leftover beside each database of a running service, as its superuser in another database", async () => {
    vi.mocked(execa).mockImplementation(((command: string, args: string[]) => {
      if (command === "docker" && args.includes("ps"))
        return Promise.resolve({
          exitCode: 0,
          stdout: JSON.stringify({ Service: "postgis" }),
          stderr: "",
        });
      return Promise.resolve({ exitCode: 0, stdout: "dropped\n", stderr: "" });
    }) as never);
    await expect(dropLeftoverPreviousDatabases(infraDir, "pre-update-1")).resolves.toEqual([
      "openmapx",
    ]);
    const [call] = dropCalls();
    expect(call?.input).toBe(coreServices.leftoverPreviousDatabaseDropSql("openmapx"));
    expect(call?.args).toEqual(
      expect.arrayContaining(["psql", "-U", "postgres", "-d", "postgres"]),
    );
    expect(call?.args).toContain(`PGOPTIONS=${coreServices.SUPERUSER_PGOPTIONS}`);
  });

  it("reports nothing when there was none, skips a service that is not running and fails on an error", async () => {
    await expect(dropLeftoverPreviousDatabases(infraDir, "pre-update-1")).resolves.toEqual([]);
    running([]);
    vi.mocked(execa).mockClear();
    await expect(dropLeftoverPreviousDatabases(infraDir, "pre-update-1")).resolves.toEqual([]);
    expect(dropCalls()).toEqual([]);
    running(["postgis"]);
    const answer = vi.mocked(execa).getMockImplementation();
    vi.mocked(execa).mockImplementation(((command: string, args: string[], options: unknown) => {
      if (args.includes("psql"))
        return Promise.resolve({ exitCode: 1, stdout: "", stderr: "database is in use" });
      return (answer as (...values: unknown[]) => unknown)(command, args, options);
    }) as never);
    await expect(dropLeftoverPreviousDatabases(infraDir, "pre-update-1")).rejects.toThrow(
      "database is in use",
    );
  });
});
