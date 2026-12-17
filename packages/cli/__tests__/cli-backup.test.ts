import { createHash } from "node:crypto";
import filesystem, {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { appendErasureRequest, initializeErasureJournal } from "@openmapx/core/erasure-journal";
import { services as coreServices } from "@openmapx/core/server";
import { Command } from "commander";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BackupPreflightError,
  createBackup,
  defaultBackupName,
  deleteBackup,
  discoverBackupableServices,
  extensionBackupOptions,
  extensionBackupServiceIds,
  formatBackupsTable,
  listBackupInventory,
  listBackups,
  pruneExpiredBackups,
  registerBackupCommands,
  writeBackupManifestAtomically,
} from "../src/commands/backup";
import { pgDumpToFile, tarVolumeToFile } from "../src/commands/backup-processes";
import { runsInAgent } from "../src/lib/agent-integrations";
import {
  assertValidBackupName,
  type BackupManifest,
  filterManifestServices,
  isValidBackupName,
  listRunningServices,
  readBackupManifest,
  readKeyFingerprints,
  recordBackupIntegrity,
  resolveBackupDir,
} from "../src/lib/backup-common";
import {
  preflightRestore,
  replayErasureRequests,
  requiredDependentStops,
  restoreBackup,
  validateRestoreDataProtection,
} from "../src/lib/backup-restore";
import { copyFormatOneFixture, formatOneManifest } from "./helpers/backup-manifest";
import { writeRecoveryKitSources } from "./helpers/recovery-kit-sources";

vi.mock("execa", () => ({ execa: vi.fn() }));
vi.mock("../src/commands/backup-processes", async (original) => ({
  ...(await original<typeof import("../src/commands/backup-processes")>()),
  pgDumpToFile: vi.fn(),
  tarVolumeToFile: vi.fn(),
}));
vi.mock("@openmapx/core/storage", async (original) => ({
  ...(await original<typeof import("@openmapx/core/storage")>()),
  measureStorage: (await import("./helpers/backup-storage")).roomyBackupsStorage,
}));
vi.mock("../src/lib/agent-integrations", async (original) => ({
  ...(await original<typeof import("../src/lib/agent-integrations")>()),
  runsInAgent: vi.fn(() => false),
}));
/**
 * Every store lock the CLI takes, and whether each effect a test observes ran
 * while one was held.
 */
const storeLock = vi.hoisted(() => ({ calls: 0, depth: 0, effects: [] as boolean[] }));
vi.mock("@openmapx/core/server", async (original) => {
  const actual = await original<typeof import("@openmapx/core/server")>();
  const services = actual.services;
  return {
    ...actual,
    services: {
      ...services,
      withBackupStoreLock: <T>(
        infraDir: string,
        run: () => Promise<T> | T,
        signal?: AbortSignal,
        waitMs?: number,
      ) => {
        storeLock.calls += 1;
        return services.withBackupStoreLock(
          infraDir,
          async () => {
            storeLock.depth += 1;
            try {
              return await run();
            } finally {
              storeLock.depth -= 1;
            }
          },
          signal,
          waitMs,
        );
      },
      updateBackupChecks: (...args: Parameters<typeof services.updateBackupChecks>) => {
        storeLock.effects.push(storeLock.depth > 0);
        return services.updateBackupChecks(...args);
      },
    },
  };
});
const restoreBackupMock = vi.hoisted(() => ({
  actual: undefined as typeof import("../src/lib/backup-restore").restoreBackup | undefined,
}));
vi.mock("../src/lib/backup-restore", async (original) => {
  const actual = await original<typeof import("../src/lib/backup-restore")>();
  restoreBackupMock.actual = actual.restoreBackup;
  return {
    ...actual,
    restoreBackup: vi.fn((...args: Parameters<typeof actual.restoreBackup>) =>
      actual.restoreBackup(...args),
    ),
  };
});

let tmp: string;
const ERASURE_KEY = Buffer.from("0123456789abcdef0123456789abcdef");
const SECRETS_KEY = Buffer.alloc(32, 5).toString("base64url");
const HELPER_IMAGE = `ghcr.io/openmapx/ops-agent@sha256:${"a".repeat(64)}`;

/** The replay marker a restore set in the database it swapped in, as its read prints it. */
function replayMarkerRead(command: string, args: string[], backup: string) {
  if (command !== "docker" || !args.some((arg) => arg.includes("FROM restore_replay_pending")))
    return undefined;
  return Promise.resolve({
    exitCode: 0,
    stdout: `${JSON.stringify({ backup, restoredAt: "2026-12-10T06:30:00.123456Z" })}\n`,
    stderr: "",
  });
}

function setupRepo(): void {
  // Workspace marker so findRepoRoot accepts this dir.
  writeFileSync(join(tmp, "pnpm-workspace.yaml"), "packages: []\n");
  // OpenMapX-specific top-level dir.
  mkdirSync(join(tmp, "services"), { recursive: true });
  mkdirSync(join(tmp, "infra", "docker", "backups"), { recursive: true, mode: 0o755 });
}

function writeManifest(slug: string, body: Record<string, unknown>) {
  const dir = join(tmp, "services", slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "service.json"), JSON.stringify(body), "utf-8");
}

/**
 * Write a format 1 manifest, filling the fields a test does not care about:
 * service versions, digests, database credentials, resolved volume names,
 * key fingerprints and the longest expiry. The fingerprints are the live key
 * files', as a backup of this instance records them, unless `manifest` names
 * others or the instance has no key files. A field given as `undefined` is
 * left out.
 */
function writeBackup(name: string, manifest: Record<string, unknown>): string {
  const dir = join(tmp, "infra", "docker", "backups", name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let keys: BackupManifest["keys"] | undefined;
  try {
    keys = readKeyFingerprints(tmp);
  } catch {
    keys = undefined;
  }
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify(formatOneManifest({ ...(keys ? { keys } : {}), ...manifest }), null, 2),
    { mode: 0o600 },
  );
  return dir;
}

function writeBackupFiles(dir: string, files: Record<string, string>): void {
  const manifestPath = join(dir, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as {
    components: Array<{ file: string; sizeBytes: number; sha256: string }>;
  };
  for (const [name, contents] of Object.entries(files)) {
    writeFileSync(join(dir, name), contents, { mode: 0o600 });
    const component = manifest.components.find((c) => c.file === name);
    if (!component) throw new Error(`Missing test manifest component for ${name}`);
    component.sizeBytes = Buffer.byteLength(contents);
    component.sha256 = createHash("sha256").update(contents).digest("hex");
  }
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf-8");
}

/** The platform database's dump, as a test backup lists it. */
const POSTGIS_DUMP = {
  kind: "database",
  service: "postgis",
  volume: "openmapx-pgdata",
  file: "postgis.dump",
  sizeBytes: 0,
  postgresUser: "postgres",
  postgresDb: "openmapx",
};

const baseService = {
  name: "Test",
  version: "1.0.0",
  quality: "built-in",
  container: { image: "t/x", tag: "latest", expose: [80] },
};

beforeEach(() => {
  delete process.env.OPENMAPX_ENABLED_SERVICES;
  process.env.RETENTION_BACKUP_DAYS = "3650";
  process.env.OPENMAPX_LAUNCHER_IMAGE = HELPER_IMAGE;
  tmp = mkdtempSync(join(tmpdir(), "openmapx-cli-backup-"));
  setupRepo();
  const journalPath = join(tmp, "infra", "docker", "data", "erasure", "journal.jsonl");
  mkdirSync(join(tmp, "infra", "docker", "data", "erasure"), {
    recursive: true,
    mode: 0o700,
  });
  initializeErasureJournal(journalPath, ERASURE_KEY, new Date("2000-01-01T00:00:00.000Z"));
  writeRecoveryKitSources(join(tmp, "infra", "docker"), {
    secretsKey: SECRETS_KEY,
    erasureJournalKey: ERASURE_KEY.toString("base64url"),
  });
  filesystem.appendFileSync(join(tmp, "infra", "docker", ".env"), "RETENTION_BACKUP_DAYS=3650\n");
});

afterEach(() => {
  delete process.env.RETENTION_BACKUP_DAYS;
  delete process.env.OPENMAPX_LAUNCHER_IMAGE;
  delete process.env.OPENMAPX_CONTROL_EXECUTION;
  delete process.env.OPENMAPX_BACKUP_STORE_LOCK_HELD;
  vi.mocked(runsInAgent).mockReturnValue(false);
  vi.mocked(execa).mockReset();
  vi.mocked(pgDumpToFile).mockReset();
  vi.mocked(tarVolumeToFile).mockReset();
  vi.mocked(restoreBackup).mockReset();
  if (restoreBackupMock.actual) {
    const actualRestore = restoreBackupMock.actual;
    vi.mocked(restoreBackup).mockImplementation((...args) => actualRestore(...args));
  }
  rmSync(tmp, { recursive: true, force: true });
});

// ─── Name validation ──────────────────────────────────────────────────────

describe("isValidBackupName", () => {
  it("accepts ISO-style names", () => {
    expect(isValidBackupName("2026-04-19T15-23-00Z")).toBe(true);
  });

  it("accepts alphanumerics, dots, underscores, hyphens", () => {
    expect(isValidBackupName("backup_v1.0-final")).toBe(true);
  });

  it("rejects empty strings", () => {
    expect(isValidBackupName("")).toBe(false);
  });

  it("accepts 128 characters and rejects 129, the manifest format's bound", () => {
    expect(isValidBackupName("a".repeat(128))).toBe(true);
    expect(isValidBackupName("a".repeat(129))).toBe(false);
  });

  it("rejects path traversal", () => {
    expect(isValidBackupName("../etc")).toBe(false);
    expect(isValidBackupName("foo/bar")).toBe(false);
  });

  it("rejects whitespace and shell metachars", () => {
    expect(isValidBackupName("foo bar")).toBe(false);
    expect(isValidBackupName("foo;rm")).toBe(false);
    expect(isValidBackupName("foo$bar")).toBe(false);
  });

  it("rejects dot, dot-dot, hidden, and flag-like names", () => {
    expect(isValidBackupName(".")).toBe(false);
    expect(isValidBackupName("..")).toBe(false);
    expect(isValidBackupName(".hidden")).toBe(false);
    expect(isValidBackupName("-rf")).toBe(false);
    expect(isValidBackupName("--name")).toBe(false);
  });
});

describe("assertValidBackupName", () => {
  it("throws for invalid names", () => {
    expect(() => assertValidBackupName("../evil")).toThrow(/Invalid backup name/);
  });
  it("does not throw for valid names", () => {
    expect(() => assertValidBackupName("good-1.0")).not.toThrow();
  });
});

describe("resolveBackupDir (shared containment guard)", () => {
  it("returns the named child directory of backups/", () => {
    expect(resolveBackupDir(tmp, "snap")).toBe(join(tmp, "infra", "docker", "backups", "snap"));
  });
  it("refuses a name that escapes the backups root", () => {
    expect(() => resolveBackupDir(tmp, "..")).toThrow(/outside backups/);
  });
  it("refuses the backups root itself", () => {
    expect(() => resolveBackupDir(tmp, ".")).toThrow(/outside backups/);
  });
});

// ─── Default name ──────────────────────────────────────────────────────────

describe("defaultBackupName", () => {
  it("renders an ISO timestamp with `:` replaced by `-`", () => {
    const name = defaultBackupName(new Date("2026-04-19T15:23:00.000Z"));
    expect(name).toBe("2026-04-19T15-23-00Z");
    expect(isValidBackupName(name)).toBe(true);
  });
});

describe("backup retention", () => {
  it.each(["invalid-selection", "stale-generation"])(
    "does not change expiry for a rejected %s policy request",
    async (mode) => {
      const { services } = await import("@openmapx/core/server"),
        infraDir = join(tmp, "infra", "docker");
      writeFileSync(join(infraDir, ".env"), "RETENTION_BACKUP_DAYS=30\n");
      await services.commitConfigurationGeneration({
        infraDir,
        services: [],
        input: {
          domain: "maps.example.test",
          selectedRoots: [],
          serviceConfigs: [],
          serviceSecrets: [],
        },
      });
      writeFileSync(join(infraDir, ".env"), "RETENTION_BACKUP_DAYS=1\n");
      const dir = writeBackup("legacy", {
          name: "legacy",
          createdAt: "2026-08-01T00:00:00.000Z",
          services: [],
        }),
        original = readFileSync(join(dir, "manifest.json"));
      await expect(
        services.commitConfigurationGeneration({
          infraDir,
          services: [],
          ...(mode === "stale-generation"
            ? { expectedCurrentRevisionId: `cfg1_${"z".repeat(43)}` }
            : {}),
          input: {
            domain: "maps.example.test",
            selectedRoots: mode === "invalid-selection" ? ["missing"] : [],
            serviceConfigs: [],
            serviceSecrets: [],
          },
        }),
      ).rejects.toThrow();
      expect(readFileSync(join(dir, "manifest.json"))).toEqual(original);
    },
  );
  it("freezes legacy expiry before a policy increase and never reverses a later shortening", async () => {
    const { services } = await import("@openmapx/core/server"),
      infraDir = join(tmp, "infra", "docker");
    process.env.RETENTION_BACKUP_DAYS = "30";
    const dir = writeBackup("legacy", {
      name: "legacy",
      createdAt: "2026-08-01T00:00:00.000Z",
      services: [],
    });
    const input = {
      domain: "maps.example.test",
      selectedRoots: [],
      serviceConfigs: [],
      serviceSecrets: [],
    };
    writeFileSync(join(infraDir, ".env"), "RETENTION_BACKUP_DAYS=30\n");
    await services.commitConfigurationGeneration({ infraDir, services: [], input });
    for (const days of [60, 5, 365]) {
      writeFileSync(join(infraDir, ".env"), `RETENTION_BACKUP_DAYS=${days}\n`);
      await services.commitConfigurationGeneration({ infraDir, services: [], input });
      expect(readBackupManifest(join(dir, "manifest.json")).expiresAt).toBe(
        days === 60 ? "2026-08-31T00:00:00.000Z" : "2026-08-06T00:00:00.000Z",
      );
    }
  });
  it("does not extend a backup's stamped expiry when retention increases", async () => {
    writeBackup("stamped", {
      name: "stamped",
      createdAt: "2026-08-01T00:00:00.000Z",
      expiresAt: "2026-08-15T00:00:00.000Z",
      services: [],
    });
    const result = await pruneExpiredBackups({
      rootDir: tmp,
      retentionDays: 365,
      now: new Date("2026-08-31T00:00:00.000Z"),
    });
    expect(result.deleted).toEqual(["stamped"]);
  });
  it("rejects an expired stamped archive before any restore, including archives without the account database", () => {
    const dir = writeBackup("expired", {
      name: "expired",
      createdAt: "2026-08-01T00:00:00.000Z",
      expiresAt: "2026-08-15T00:00:00.000Z",
      services: [],
    });
    const manifest = readBackupManifest(join(dir, "manifest.json"));
    expect(() =>
      validateRestoreDataProtection(manifest, {
        rootDir: tmp,
        retentionDays: 365,
        now: new Date("2026-08-31T00:00:00.000Z"),
      }),
    ).toThrow(/expired|retention/i);
  });
  it("rejects invalid portable expiry fields", () => {
    const dir = writeBackup("invalid-expiry", {
      name: "invalid-expiry",
      createdAt: "2026-08-01T00:00:00.000Z",
      expiresAt: "2026-07-01T00:00:00.000Z",
      services: [],
    });
    expect(() => readBackupManifest(join(dir, "manifest.json"))).toThrow(/expiry/i);
  });
  it("deletes only valid backups strictly older than the retention boundary", async () => {
    writeBackup("old", { name: "old", createdAt: "2026-07-01T00:00:00.000Z", services: [] });
    writeBackup("boundary", {
      name: "boundary",
      createdAt: "2026-08-01T00:00:00.000Z",
      services: [],
    });
    writeBackup("fresh", { name: "fresh", createdAt: "2026-08-02T00:00:00.000Z", services: [] });

    const result = await pruneExpiredBackups({
      rootDir: tmp,
      retentionDays: 30,
      now: new Date("2026-08-31T00:00:00.000Z"),
    });

    expect(result.deleted).toEqual(["old"]);
    expect(existsSync(join(tmp, "infra", "docker", "backups", "old"))).toBe(false);
    expect(existsSync(join(tmp, "infra", "docker", "backups", "boundary"))).toBe(true);
    expect(existsSync(join(tmp, "infra", "docker", "backups", "fresh"))).toBe(true);
  });

  it("rejects invalid retention values without deleting anything", async () => {
    writeBackup("old", { name: "old", createdAt: "2026-01-01T00:00:00.000Z", services: [] });
    await expect(pruneExpiredBackups({ rootDir: tmp, retentionDays: 0 })).rejects.toThrow(
      /retention/i,
    );
    expect(existsSync(join(tmp, "infra", "docker", "backups", "old"))).toBe(true);
  });

  it("expires an old incomplete backup directory that has no readable manifest", async () => {
    const incomplete = join(tmp, "infra", "docker", "backups", "incomplete");
    mkdirSync(incomplete, { mode: 0o700 });
    writeFileSync(join(incomplete, "partial.sql.gz"), "sensitive partial dump", { mode: 0o600 });
    const old = new Date("2026-07-01T00:00:00.000Z");
    utimesSync(incomplete, old, old);

    const result = await pruneExpiredBackups({
      rootDir: tmp,
      retentionDays: 30,
      now: new Date("2026-08-31T00:00:00.000Z"),
    });

    expect(result.deleted).toContain("incomplete");
    expect(existsSync(incomplete)).toBe(false);
  });
});

// ─── Manifest reading + filtering ─────────────────────────────────────────

describe("readBackupManifest", () => {
  it("rejects missing and newer manifest format versions", () => {
    const missing = writeBackup("missing-format", {
      formatVersion: undefined,
      name: "missing-format",
      createdAt: "2026-04-19T00:00:00Z",
      services: [],
    });
    const newer = writeBackup("newer-format", {
      formatVersion: 2,
      name: "newer-format",
      createdAt: "2026-04-19T00:00:00Z",
      services: [],
    });

    expect(() => readBackupManifest(join(missing, "manifest.json"))).toThrow(/format version/i);
    expect(() => readBackupManifest(join(newer, "manifest.json"))).toThrow(
      "This backup was written by a newer release (format 2); restore it with that release",
    );
  });

  it("requires a digest and kind-specific restore metadata for every component", () => {
    const missingDigest = writeBackup("missing-digest", {
      name: "missing-digest",
      createdAt: "2026-04-19T00:00:00Z",
      services: [{ id: "postgis" }],
      components: [
        {
          kind: "database",
          service: "postgis",
          volume: "db",
          file: "db.dump",
          sizeBytes: 1,
          sha256: undefined,
        },
      ],
    });
    const missingPostgresMetadata = writeBackup("missing-postgres-metadata", {
      name: "missing-postgres-metadata",
      createdAt: "2026-04-19T00:00:00Z",
      services: [{ id: "postgis" }],
      components: [
        {
          kind: "database",
          service: "postgis",
          volume: "db",
          file: "db.dump",
          sizeBytes: 1,
          postgresUser: undefined,
          postgresDb: undefined,
        },
      ],
    });
    const missingVolumeName = writeBackup("missing-volume-name", {
      name: "missing-volume-name",
      createdAt: "2026-04-19T00:00:00Z",
      services: [{ id: "tileserver" }],
      components: [
        {
          kind: "volume",
          service: "tileserver",
          volume: "tiles",
          file: "tiles.tar.gz",
          sizeBytes: 1,
          resolvedName: undefined,
        },
      ],
    });

    expect(() => readBackupManifest(join(missingDigest, "manifest.json"))).toThrow(/digest/i);
    expect(() => readBackupManifest(join(missingPostgresMetadata, "manifest.json"))).toThrow(
      /postgres user/i,
    );
    expect(() => readBackupManifest(join(missingVolumeName, "manifest.json"))).toThrow(
      /docker volume name/i,
    );
  });

  it("reads the committed format 1 manifest, which every later release must read", () => {
    const dir = copyFormatOneFixture(join(tmp, "infra", "docker", "backups"), "fixture");
    const manifest = readBackupManifest(join(dir, "manifest.json"));
    expect(manifest.components.map((component) => component.kind)).toEqual([
      "database",
      "volume",
      "recovery-kit",
      "extension-state",
    ]);
    expect(manifest.release?.ociDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  it("rejects a manifest that is not JSON", () => {
    const dir = join(tmp, "infra", "docker", "backups", "not-json");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "manifest.json"), "{", "utf-8");
    expect(() => readBackupManifest(join(dir, "manifest.json"))).toThrow(
      /Malformed backup manifest/,
    );
  });

  it("rejects replaced, symlinked and hard-linked manifests", () => {
    const dir = writeBackup("trusted", {
      name: "trusted",
      createdAt: "2026-04-19T00:00:00Z",
      services: [],
    });
    const manifest = join(dir, "manifest.json");
    const symlink = join(dir, "manifest-link.json");
    symlinkSync(manifest, symlink);
    expect(() => readBackupManifest(symlink)).toThrow(/private regular file/);
    const hardlink = join(dir, "manifest-hardlink.json");
    linkSync(manifest, hardlink);
    expect(() => readBackupManifest(hardlink)).toThrow(/private regular file/);
  });

  it.each(["symlink", "regular file"] as const)(
    "does not consume a %s substituted after observing the original manifest",
    (replacement) => {
      const dir = writeBackup("trusted", {
        name: "trusted",
        createdAt: "2026-04-19T00:00:00Z",
        services: [],
      });
      const foreignDir = writeBackup("foreign", {
        name: "foreign",
        createdAt: "2026-04-19T00:00:00Z",
        services: [],
      });
      const manifest = join(dir, "manifest.json"),
        foreignManifest = join(foreignDir, "manifest.json"),
        original = statSync(manifest),
        nativeLstat = filesystem.lstatSync,
        nativeFstat = filesystem.fstatSync;
      let replaced = false;
      // Perform real replacement after the native observation returns. The legacy
      // reader observed a pathname; the fixed reader observes its already-open FD.
      const replaceObservedManifest = (stat: { dev: number | bigint; ino: number | bigint }) => {
        if (replaced || stat.dev !== original.dev || stat.ino !== original.ino) return;
        replaced = true;
        renameSync(manifest, join(dir, "original-manifest.json"));
        if (replacement === "symlink") symlinkSync(foreignManifest, manifest);
        else renameSync(foreignManifest, manifest);
      };
      const lstat = vi.spyOn(filesystem, "lstatSync").mockImplementation((path, options) => {
        const stat = nativeLstat(path, options);
        if (stat) replaceObservedManifest(stat);
        return stat;
      });
      const fstat = vi.spyOn(filesystem, "fstatSync").mockImplementation((fd, options) => {
        const stat = nativeFstat(fd, options);
        replaceObservedManifest(stat);
        return stat;
      });
      syncBuiltinESMExports();
      try {
        expect(readBackupManifest(manifest).name).toBe("trusted");
        expect(replaced).toBe(true);
        expect(JSON.parse(readFileSync(manifest, "utf8")).name).toBe("foreign");
      } finally {
        lstat.mockRestore();
        fstat.mockRestore();
        syncBuiltinESMExports();
      }
    },
  );

  it("publishes a private manifest atomically and flushes temporary names", () => {
    const dir = join(tmp, "infra", "docker", "backups", "atomic");
    mkdirSync(dir, { recursive: true });
    const manifest: BackupManifest = {
      formatVersion: 1,
      instanceId: "4c1f3a52-8d0e-4b7a-9e21-6f5d8c3b2a10",
      name: "atomic",
      createdAt: "2026-04-19T00:00:00.000Z",
      expiresAt: "2026-05-19T00:00:00.000Z",
      scope: "instance",
      labels: {},
      release: null,
      databaseMigration: null,
      keys: { secretsKey: "a".repeat(64), erasureJournalKey: "b".repeat(64) },
      services: [{ id: "postgis", version: "1.0.0" }],
      components: [
        {
          kind: "database",
          service: "postgis",
          volume: "openmapx-pgdata",
          file: "postgis__openmapx-pgdata.dump",
          sizeBytes: 1,
          sha256: "1".repeat(64),
          postgresUser: "postgres",
          postgresDb: "openmapx",
        },
      ],
      foreignComponents: [],
      componentOrder: ["postgis__openmapx-pgdata.dump"],
    };
    writeBackupManifestAtomically(join(dir, "manifest.json"), manifest);
    expect(statSync(join(dir, "manifest.json")).mode & 0o777).toBe(0o400);
    expect(readBackupManifest(join(dir, "manifest.json"))).toEqual(manifest);
    expect(readdirSync(dir).filter((name) => name.endsWith(".partial"))).toEqual([]);
  });

  it("requires versioned service metadata", () => {
    const dir = writeBackup("service-versions", {
      name: "service-versions",
      createdAt: "2026-04-19T00:00:00Z",
      services: [
        { id: "timeline", version: "2.3.4" },
        { id: "missing-version", version: undefined },
      ],
    });

    expect(() => readBackupManifest(join(dir, "manifest.json"))).toThrow(/Invalid service version/);
  });

  it("preserves resolvedName + postgresUser/postgresDb on volume / database components", () => {
    const dir = writeBackup("with-resolved", {
      name: "with-resolved",
      createdAt: "2026-04-19T00:00:00Z",
      services: [{ id: "postgis" }, { id: "tileserver" }],
      components: [
        {
          kind: "database",
          service: "postgis",
          volume: "openmapx-pgdata",
          file: "postgis__openmapx-pgdata.dump",
          sizeBytes: 1024,
          postgresUser: "alice",
          postgresDb: "mydb",
        },
        {
          kind: "volume",
          service: "tileserver",
          volume: "openmapx-tiles",
          resolvedName: "myproject_openmapx-tiles",
          file: "tileserver__openmapx-tiles.tar.gz",
          sizeBytes: 2048,
        },
      ],
    });
    const m = readBackupManifest(join(dir, "manifest.json"));
    expect(m.components[0]).toMatchObject({ postgresUser: "alice", postgresDb: "mydb" });
    expect(m.components[1]).toMatchObject({ resolvedName: "myproject_openmapx-tiles" });
  });

  const volumeComponent = (change: Record<string, unknown>) => ({
    kind: "volume",
    service: "postgis",
    volume: "v",
    file: "postgis__v.tar.gz",
    sizeBytes: 1,
    ...change,
  });
  const databaseComponent = (change: Record<string, unknown>) => ({
    kind: "database",
    service: "postgis",
    volume: "v",
    file: "postgis__v.dump",
    sizeBytes: 1,
    ...change,
  });

  it.each([
    ["a volume resolvedName that is a host path", volumeComponent({ resolvedName: "/etc" })],
    ["a volume resolvedName that starts with a dash", volumeComponent({ resolvedName: "-v" })],
    ["a traversing backup file", volumeComponent({ file: "../../../etc/passwd" })],
    ["a postgres user that starts with a dash", databaseComponent({ postgresUser: "--host=evil" })],
    [
      "a postgres database that starts with a dash",
      databaseComponent({ postgresDb: "--host=evil" }),
    ],
    [
      "compose interpolation in postgres backup metadata",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: test data is literal Compose interpolation syntax
      databaseComponent({ postgresUser: "${POSTGRES_USER:-timeline}" }),
    ],
    [
      "a database dump that is not a custom-format archive",
      databaseComponent({ file: "v.sql.gz" }),
    ],
  ])("rejects %s", (_name, component) => {
    const dir = writeBackup("bad-component", {
      name: "bad-component",
      createdAt: "2026-04-19T00:00:00Z",
      services: [{ id: "postgis" }],
      components: [component],
    });
    expect(() => readBackupManifest(join(dir, "manifest.json"))).toThrow(/Invalid|must end in/);
  });

  it("rejects a service id that is not a slug", () => {
    const dir = writeBackup("bad-service", {
      name: "bad-service",
      createdAt: "2026-04-19T00:00:00Z",
      services: [{ id: "--rm" }],
    });
    expect(() => readBackupManifest(join(dir, "manifest.json"))).toThrow(/Invalid service id/);
  });

  it("accepts a complete portable manifest and drops what it does not know", () => {
    const manifest: BackupManifest = {
      formatVersion: 1,
      instanceId: "4c1f3a52-8d0e-4b7a-9e21-6f5d8c3b2a10",
      name: "complete",
      createdAt: "2026-04-19T00:00:00Z",
      expiresAt: "2026-05-19T00:00:00Z",
      scope: "instance",
      labels: {},
      release: null,
      databaseMigration: null,
      keys: { secretsKey: "a".repeat(64), erasureJournalKey: "b".repeat(64) },
      services: [{ id: "tileserver", version: "1.0.0" }],
      components: [
        {
          kind: "volume",
          service: "tileserver",
          volume: "tiles",
          resolvedName: "openmapx_openmapx-pgdata",
          file: "tileserver__tiles.tar.gz",
          sizeBytes: 1,
          sha256: "1".repeat(64),
        },
        {
          kind: "database",
          service: "tileserver",
          volume: "database",
          file: "tileserver__database.dump",
          sizeBytes: 2,
          sha256: "2".repeat(64),
          postgresUser: "postgres",
          postgresDb: "openmapx",
        },
      ],
      foreignComponents: [],
      componentOrder: ["tileserver__tiles.tar.gz", "tileserver__database.dump"],
    };
    const { foreignComponents: _foreign, componentOrder: _order, ...written } = manifest;
    const dir = writeBackup("complete", { ...written, laterField: true });
    expect(readBackupManifest(join(dir, "manifest.json"))).toEqual(manifest);
  });

  it("rejects a missing file", () => {
    expect(() => readBackupManifest(join(tmp, "missing.json"))).toThrow(/not found/);
  });

  it("rejects malformed manifests", () => {
    const path = join(tmp, "bad.json");
    writeFileSync(path, JSON.stringify({ wrong: true }), "utf-8");
    expect(() => readBackupManifest(path)).toThrow(/Malformed/);
  });

  it("accepts the applied release and database migration, and rejects malformed ones", () => {
    const named = writeBackup("named", {
      name: "named",
      createdAt: "2026-04-19T00:00:00Z",
      release: { release: "2026.11.0", manifestDigest: "a".repeat(64), ociDigest: "c".repeat(64) },
      databaseMigration: { tag: "0001_database_objects", when: 1795494877369 },
      services: [],
    });
    expect(readBackupManifest(join(named, "manifest.json"))).toMatchObject({
      release: { release: "2026.11.0", manifestDigest: "a".repeat(64), ociDigest: "c".repeat(64) },
      databaseMigration: { tag: "0001_database_objects", when: 1795494877369 },
    });
    const withoutRegistryDigest = writeBackup("without-registry-digest", {
      name: "without-registry-digest",
      createdAt: "2026-04-19T00:00:00Z",
      release: { release: "2026.11.0", manifestDigest: "a".repeat(64) },
      services: [],
    });
    expect(() => readBackupManifest(join(withoutRegistryDigest, "manifest.json"))).toThrow(
      /backup release/,
    );
    const missingRelease = writeBackup("missing-release", {
      name: "missing-release",
      createdAt: "2026-04-19T00:00:00Z",
      release: undefined,
      services: [],
    });
    expect(() => readBackupManifest(join(missingRelease, "manifest.json"))).toThrow(
      /backup release/,
    );
    const badMigration = writeBackup("bad-migration", {
      name: "bad-migration",
      createdAt: "2026-04-19T00:00:00Z",
      databaseMigration: { tag: "baseline", when: 1 },
      services: [],
    });
    expect(() => readBackupManifest(join(badMigration, "manifest.json"))).toThrow(
      /database migration/,
    );
  });

  it("rejects a component of a service the backup does not list", () => {
    const dir = writeBackup("orphan-component", {
      name: "orphan-component",
      createdAt: "2026-04-19T00:00:00Z",
      services: [{ id: "postgis" }],
      components: [databaseComponent({ service: "timeline" })],
    });
    expect(() => readBackupManifest(join(dir, "manifest.json"))).toThrow(
      /names a service the backup does not list/,
    );
  });
});

describe("filterManifestServices", () => {
  const m = coreServices.parseBackupManifest(
    formatOneManifest({
      name: "t",
      createdAt: "2026-04-19T00:00:00Z",
      services: [{ id: "postgis" }, { id: "tileserver" }],
      components: [
        {
          kind: "database",
          service: "postgis",
          volume: "openmapx-pgdata",
          file: "postgis__openmapx-pgdata.dump",
          sizeBytes: 1,
        },
        { kind: "search-index", file: "search-index.bin", sizeBytes: 1, sha256: "0".repeat(64) },
        {
          kind: "volume",
          service: "tileserver",
          volume: "tiles",
          file: "tileserver__tiles.tar.gz",
          sizeBytes: 1,
        },
      ],
    }),
    "test",
  );

  it("restricts services and components to a subset and leaves out components of no service", () => {
    const out = filterManifestServices(m, ["postgis"]);
    expect(out.services.map((s) => s.id)).toEqual(["postgis"]);
    expect(out.components.map((c) => c.file)).toEqual(["postgis__openmapx-pgdata.dump"]);
    expect(out.foreignComponents).toEqual([]);
    expect(out.componentOrder).toEqual(["postgis__openmapx-pgdata.dump"]);
  });

  it("throws when an id is unknown", () => {
    expect(() => filterManifestServices(m, ["does-not-exist"])).toThrow(/does not contain/);
  });
});

// ─── Discovery ─────────────────────────────────────────────────────────────

describe("discoverBackupableServices", () => {
  it("discovers one versioned pg_dump target and three versioned tar targets for Dawarich", async () => {
    process.env.OPENMAPX_ENABLED_SERVICES = "dawarich-app";

    const targets = await discoverBackupableServices({
      rootDir: process.cwd(),
      serviceIds: ["dawarich-postgis", "dawarich-app", "dawarich-sidekiq"],
    });

    expect(targets).toEqual([
      {
        id: "dawarich-app",
        version: "1.19.0",
        volumes: [
          {
            serviceId: "dawarich-app",
            volumeName: "openmapx-dawarich-public",
            mode: "tar",
          },
          {
            serviceId: "dawarich-app",
            volumeName: "openmapx-dawarich-watched",
            mode: "tar",
          },
          {
            serviceId: "dawarich-app",
            volumeName: "openmapx-dawarich-storage",
            mode: "tar",
          },
        ],
      },
      {
        id: "dawarich-postgis",
        version: "18-3.6",
        postgresUser: "postgres",
        postgresDb: "dawarich_production",
        volumes: [
          {
            serviceId: "dawarich-postgis",
            volumeName: "openmapx-dawarich-db-data",
            mode: "pg_dump",
          },
        ],
      },
    ]);
  });

  it("returns only services with backup-true volumes", async () => {
    writeManifest("postgis", {
      ...baseService,
      id: "postgis",
      container: {
        ...baseService.container,
        environment: { POSTGRES_USER: "postgres", POSTGRES_DB: "openmapx" },
      },
      volumes: [
        {
          name: "openmapx-pgdata",
          mountAt: "/var/lib/postgresql",
          backup: true,
          backupMode: "pg_dump",
        },
      ],
    });
    writeManifest("tileserver", {
      ...baseService,
      id: "tileserver",
      volumes: [{ name: "openmapx-tiles", mountAt: "/data", backup: true, backupMode: "tar" }],
    });
    writeManifest("redis", {
      ...baseService,
      id: "redis",
      volumes: [{ name: "openmapx-redis", mountAt: "/data" }],
    });
    writeManifest("nodata", { ...baseService, id: "nodata" });

    process.env.OPENMAPX_ENABLED_SERVICES = "postgis,tileserver,redis,nodata";
    const targets = await discoverBackupableServices({ rootDir: tmp });
    const ids = targets.map((t) => t.id).sort();
    expect(ids).toEqual(["postgis", "tileserver"]);

    const pg = targets.find((t) => t.id === "postgis");
    expect(pg?.version).toBe("1.0.0");
    expect(pg?.postgresUser).toBe("postgres");
    expect(pg?.postgresDb).toBe("openmapx");
    expect(pg?.volumes).toEqual([
      { serviceId: "postgis", volumeName: "openmapx-pgdata", mode: "pg_dump" },
    ]);
  });

  it("uses declared per-volume modes for every service", async () => {
    writeManifest("timeline", {
      ...baseService,
      id: "timeline",
      container: {
        ...baseService.container,
        environment: {
          POSTGRES_USER: "timeline",
          POSTGRES_DB: "timeline",
          POSTGRES_PASSWORD: "secret",
        },
      },
      volumes: [
        { name: "openmapx-timeline-db", mountAt: "/db", backup: true, backupMode: "pg_dump" },
        { name: "openmapx-timeline-files", mountAt: "/files", backup: true, backupMode: "tar" },
      ],
    });
    writeManifest("postgis", {
      ...baseService,
      id: "postgis",
      container: {
        ...baseService.container,
        environment: { POSTGRES_USER: "postgres", POSTGRES_DB: "openmapx" },
      },
      volumes: [{ name: "openmapx-pgdata", mountAt: "/db", backup: true, backupMode: "pg_dump" }],
    });

    process.env.OPENMAPX_ENABLED_SERVICES = "timeline,postgis";
    const targets = await discoverBackupableServices({
      rootDir: tmp,
      serviceIds: ["timeline", "postgis"],
    });

    expect(targets.find((target) => target.id === "timeline")).toMatchObject({
      postgresUser: "timeline",
      postgresDb: "timeline",
      volumes: [
        { volumeName: "openmapx-timeline-db", mode: "pg_dump" },
        { volumeName: "openmapx-timeline-files", mode: "tar" },
      ],
    });
    expect(targets.find((target) => target.id === "postgis")?.volumes[0]?.mode).toBe("pg_dump");
    expect(JSON.stringify(targets)).not.toContain("secret");
  });

  it("respects the serviceIds allow-list", async () => {
    writeManifest("postgis", {
      ...baseService,
      id: "postgis",
      container: {
        ...baseService.container,
        environment: { POSTGRES_USER: "postgres", POSTGRES_DB: "openmapx" },
      },
      volumes: [
        {
          name: "openmapx-pgdata",
          mountAt: "/var/lib/postgresql",
          backup: true,
          backupMode: "pg_dump",
        },
      ],
    });
    writeManifest("tileserver", {
      ...baseService,
      id: "tileserver",
      volumes: [{ name: "openmapx-tiles", mountAt: "/data", backup: true, backupMode: "tar" }],
    });
    process.env.OPENMAPX_ENABLED_SERVICES = "postgis,tileserver";
    const out = await discoverBackupableServices({ rootDir: tmp, serviceIds: ["postgis"] });
    expect(out.map((t) => t.id)).toEqual(["postgis"]);
  });

  it("includes backupable services from the local selection file", async () => {
    writeManifest("postgis", {
      ...baseService,
      id: "postgis",
      container: {
        ...baseService.container,
        environment: { POSTGRES_USER: "postgres", POSTGRES_DB: "openmapx" },
      },
      volumes: [
        {
          name: "openmapx-pgdata",
          mountAt: "/var/lib/postgresql",
          backup: true,
          backupMode: "pg_dump",
        },
      ],
    });
    writeManifest("tileserver", {
      ...baseService,
      id: "tileserver",
      volumes: [{ name: "openmapx-tiles", mountAt: "/data", backup: true, backupMode: "tar" }],
    });
    const selection = coreServices.serviceSelectionPath(join(tmp, "infra", "docker"));
    mkdirSync(dirname(selection), { recursive: true, mode: 0o700 });
    writeFileSync(selection, JSON.stringify({ selected: ["postgis", "tileserver"] }), {
      encoding: "utf-8",
      mode: 0o600,
    });

    const out = await discoverBackupableServices({ rootDir: tmp });

    expect(out.map((t) => t.id).sort()).toEqual(["postgis", "tileserver"]);
  });
});

describe("backup volume modes", () => {
  function mockSuccessfulDocker(): void {
    vi.mocked(pgDumpToFile).mockImplementation(async (_ctx, _service, _user, _db, output) => {
      writeFileSync(output, gzipSync("dump"));
    });
    vi.mocked(tarVolumeToFile).mockImplementation(async (_volume, directory, name) => {
      const bytes = Buffer.from("synthetic archive");
      writeFileSync(join(directory, name), bytes, { mode: 0o600 });
      return { sizeBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    });
    vi.mocked(execa).mockImplementation(((command: string, args: string[]) => {
      if (command === "gunzip") {
        return Object.assign(Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }), {
          stdout: Readable.from(["dump"]),
        });
      }
      if (command === "docker" && args.includes("pg_dump")) {
        return Object.assign(Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }), {
          stdout: Readable.from(["dump"]),
        });
      }
      if (command === "docker" && args.includes("ps")) {
        return Promise.resolve({ exitCode: 0, stdout: '{"Service":"timeline"}\n', stderr: "" });
      }
      if (command === "docker" && args.includes("config")) {
        return Promise.resolve({
          exitCode: 0,
          stdout: JSON.stringify({
            name: "openmapx",
            volumes: { "openmapx-files": { name: "openmapx_openmapx-files" } },
          }),
          stderr: "",
        });
      }
      return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
    }) as never);
  }

  function mockedCommandCalls(): Array<[string, string]> {
    return vi
      .mocked(execa)
      .mock.calls.map((call) => [
        typeof call[0] === "string" ? call[0] : call[0].toString(),
        Array.isArray(call[1]) ? call[1].join(" ") : "",
      ]);
  }

  it("creates generic mixed-mode backups with pg_dump before stopping for tar and writes service versions", async () => {
    writeManifest("timeline", {
      ...baseService,
      id: "timeline",
      version: "2.3.4",
      container: {
        ...baseService.container,
        environment: {
          POSTGRES_USER: "timeline_2026$archive",
          POSTGRES_DB: "timeline_2026$archive",
        },
      },
      volumes: [
        { name: "openmapx-db", mountAt: "/db", backup: true, backupMode: "pg_dump" },
        { name: "openmapx-files", mountAt: "/files", backup: true, backupMode: "tar" },
      ],
    });
    process.env.OPENMAPX_ENABLED_SERVICES = "timeline";
    mockSuccessfulDocker();

    const result = await createBackup({ rootDir: tmp, name: "mixed", serviceIds: ["timeline"] });
    const calls = mockedCommandCalls();
    const pgDump = vi.mocked(pgDumpToFile).mock.invocationCallOrder[0];
    const stopIndex = calls.findIndex(([, args]) => args.includes(" stop timeline"));
    const stop = vi.mocked(execa).mock.invocationCallOrder[stopIndex];
    const tar = vi.mocked(tarVolumeToFile).mock.invocationCallOrder[0];
    if (pgDump === undefined || stop === undefined || tar === undefined)
      throw Error("Missing backup lifecycle call");

    expect(pgDump).toBeGreaterThan(0);
    expect(stop).toBeGreaterThan(pgDump);
    expect(tar).toBeGreaterThan(stop);
    expect(result.manifest.services).toEqual([{ id: "timeline", version: "2.3.4" }]);
    expect(result.manifest.components.map((component) => component.kind)).toEqual([
      "database",
      "volume",
    ]);
    expect(result.manifest.components[0]).toMatchObject({
      service: "timeline",
      volume: "openmapx-db",
      file: "timeline__openmapx-db.dump",
      postgresUser: "timeline_2026$archive",
      postgresDb: "timeline_2026$archive",
    });
    expect(result.manifest.components[1]).toMatchObject({
      service: "timeline",
      volume: "openmapx-files",
      resolvedName: "openmapx_openmapx-files",
      file: "timeline__openmapx-files.tar.gz",
    });
    const written = readBackupManifest(join(result.directory, "manifest.json"));
    expect(written).toEqual(result.manifest);
    expect(written.keys).toEqual({
      secretsKey: createHash("sha256").update(SECRETS_KEY).digest("hex"),
      erasureJournalKey: createHash("sha256")
        .update(ERASURE_KEY.toString("base64url"))
        .digest("hex"),
    });
    expect(readFileSync(join(result.directory, "manifest.json"), "utf8")).not.toContain(
      SECRETS_KEY,
    );
  });

  it("refuses a name longer than 128 characters before any dump runs", async () => {
    writeManifest("postgis", {
      ...baseService,
      id: "postgis",
      container: {
        ...baseService.container,
        environment: { POSTGRES_USER: "postgres", POSTGRES_DB: "openmapx" },
      },
      volumes: [{ name: "openmapx-pgdata", mountAt: "/db", backup: true, backupMode: "pg_dump" }],
    });
    process.env.OPENMAPX_ENABLED_SERVICES = "postgis";
    mockSuccessfulDocker();

    await expect(createBackup({ rootDir: tmp, name: "a".repeat(129) })).rejects.toThrow(
      /Invalid backup name/,
    );
    expect(pgDumpToFile).not.toHaveBeenCalled();
    expect(execa).not.toHaveBeenCalled();
    expect(readdirSync(join(tmp, "infra", "docker", "backups"))).toEqual([]);
  });

  it("refuses a backup before any dump or stop when the store already holds 512 backups", async () => {
    writeManifest("postgis", {
      ...baseService,
      id: "postgis",
      container: {
        ...baseService.container,
        environment: { POSTGRES_USER: "postgres", POSTGRES_DB: "openmapx" },
      },
      volumes: [{ name: "openmapx-pgdata", mountAt: "/db", backup: true, backupMode: "pg_dump" }],
    });
    process.env.OPENMAPX_ENABLED_SERVICES = "postgis";
    mockSuccessfulDocker();
    const backups = join(tmp, "infra", "docker", "backups");
    for (let index = 0; index < 512; index++)
      mkdirSync(join(backups, `kept-${index}`), { recursive: true });

    await expect(createBackup({ rootDir: tmp, name: "one-too-many" })).rejects.toThrow(
      "The backup store already holds 512 backups; prune or delete backups first",
    );
    expect(pgDumpToFile).not.toHaveBeenCalled();
    expect(execa).not.toHaveBeenCalled();
    expect(existsSync(join(backups, "one-too-many"))).toBe(false);
  });

  it("refuses to start when a key file cannot be read", async () => {
    writeManifest("timeline", {
      ...baseService,
      id: "timeline",
      container: {
        ...baseService.container,
        environment: { POSTGRES_USER: "postgres", POSTGRES_DB: "timeline" },
      },
      volumes: [{ name: "openmapx-db", mountAt: "/db", backup: true, backupMode: "pg_dump" }],
    });
    process.env.OPENMAPX_ENABLED_SERVICES = "timeline";
    rmSync(join(tmp, "infra", "docker", "secrets", "secrets-key"));
    mockSuccessfulDocker();

    await expect(createBackup({ rootDir: tmp, name: "no-keys" })).rejects.toThrow(
      "The key file secrets/secrets-key cannot be read",
    );
    expect(pgDumpToFile).not.toHaveBeenCalled();
    expect(existsSync(join(tmp, "infra", "docker", "backups", "no-keys"))).toBe(false);
  });

  // Community admission already bounds versions to semantic versions of at
  // most 256 characters; a service manifest's own schema does not.
  it("refuses a service whose version the manifest cannot record before any stop", async () => {
    writeManifest("notes", {
      ...baseService,
      id: "notes",
      version: `1.0.0-${"x".repeat(251)}`,
      volumes: [
        { name: "openmapx-notes-files", mountAt: "/files", backup: true, backupMode: "tar" },
      ],
    });
    process.env.OPENMAPX_ENABLED_SERVICES = "notes";
    mockSuccessfulDocker();

    const backup = createBackup({ rootDir: tmp, name: "long-version", serviceIds: ["notes"] });
    await expect(backup).rejects.toBeInstanceOf(BackupPreflightError);
    await expect(backup).rejects.toThrow(
      `Service notes has the version "1.0.0-${"x".repeat(58)}…" (257 characters), which this backup format cannot record`,
    );
    expect(mockedCommandCalls().filter(([, args]) => args.includes(" stop "))).toEqual([]);
    expect(tarVolumeToFile).not.toHaveBeenCalled();
    expect(readdirSync(join(tmp, "infra", "docker", "backups"))).toEqual([]);
  });

  it("refuses a backup whose manifest would exceed the bound every reader applies before any stop", async () => {
    writeManifest("notes", {
      ...baseService,
      id: "notes",
      volumes: Array.from({ length: 1100 }, (_, index) => ({
        name: `openmapx-${String(index).padStart(4, "0")}-${"x".repeat(226)}`,
        mountAt: `/files/${index}`,
        backup: true,
        backupMode: "tar",
      })),
    });
    process.env.OPENMAPX_ENABLED_SERVICES = "notes";
    mockSuccessfulDocker();

    const backup = createBackup({ rootDir: tmp, name: "too-large", serviceIds: ["notes"] });
    await expect(backup).rejects.toBeInstanceOf(BackupPreflightError);
    await expect(backup).rejects.toThrow("a backup manifest holds at most 1048576 bytes");
    expect(mockedCommandCalls().filter(([, args]) => args.includes(" stop "))).toEqual([]);
    expect(tarVolumeToFile).not.toHaveBeenCalled();
    expect(readdirSync(join(tmp, "infra", "docker", "backups"))).toEqual([]);
  });

  it("removes the directory when a component the manifest cannot record fails the backup at publication", async () => {
    writeManifest("notes", {
      ...baseService,
      id: "notes",
      volumes: [
        { name: "openmapx-notes-files", mountAt: "/files", backup: true, backupMode: "tar" },
      ],
    });
    process.env.OPENMAPX_ENABLED_SERVICES = "notes";
    mockSuccessfulDocker();
    const docker = vi.mocked(execa).getMockImplementation();
    vi.mocked(execa).mockImplementation(((command: string, args: string[], options: unknown) =>
      command === "docker" && args.includes("config")
        ? Promise.resolve({
            exitCode: 0,
            stdout: JSON.stringify({
              name: "openmapx",
              volumes: { "openmapx-notes-files": { name: "not/a-volume-name" } },
            }),
            stderr: "",
          })
        : (docker as (...values: unknown[]) => unknown)(command, args, options)) as never);

    await expect(
      createBackup({ rootDir: tmp, name: "unrecordable", serviceIds: ["notes"] }),
    ).rejects.toThrow("Invalid docker volume name");
    expect(tarVolumeToFile).toHaveBeenCalledTimes(1);
    expect(readdirSync(join(tmp, "infra", "docker", "backups"))).toEqual([]);
  });

  it("refuses an applied migration whose tag the manifest cannot record before any dump or stop", async () => {
    writeManifest("postgis", {
      ...baseService,
      id: "postgis",
      container: {
        ...baseService.container,
        environment: { POSTGRES_USER: "postgres", POSTGRES_DB: "openmapx" },
      },
      volumes: [{ name: "openmapx-pgdata", mountAt: "/db", backup: true, backupMode: "pg_dump" }],
    });
    const meta = join(tmp, "apps", "api", "src", "db", "migrations", "meta");
    mkdirSync(meta, { recursive: true });
    writeFileSync(
      join(meta, "_journal.json"),
      JSON.stringify({ entries: [{ tag: "0001_bad\u0007tag", when: 2000 }] }),
    );
    process.env.OPENMAPX_ENABLED_SERVICES = "postgis";
    mockSuccessfulDocker();
    const docker = vi.mocked(execa).getMockImplementation();
    vi.mocked(execa).mockImplementation(((command: string, args: string[], options: unknown) =>
      command === "docker" && args.some((arg) => arg.includes("drizzle.__drizzle_migrations"))
        ? Promise.resolve({ exitCode: 0, stdout: "2000|f|f|\n", stderr: "" })
        : (docker as (...values: unknown[]) => unknown)(command, args, options)) as never);

    const backup = createBackup({ rootDir: tmp, name: "bad-tag" });
    await expect(backup).rejects.toBeInstanceOf(BackupPreflightError);
    await expect(backup).rejects.toThrow(
      `The API database's newest migration has the tag "0001_bad\\u0007tag" (12 characters), which this backup format cannot record`,
    );
    expect(pgDumpToFile).not.toHaveBeenCalled();
    expect(mockedCommandCalls().filter(([, args]) => args.includes(" stop "))).toEqual([]);
    expect(readdirSync(join(tmp, "infra", "docker", "backups"))).toEqual([]);
  });

  it("records the API database's newest migration, named from the checkout journal", async () => {
    writeManifest("postgis", {
      ...baseService,
      id: "postgis",
      container: {
        ...baseService.container,
        environment: { POSTGRES_USER: "postgres", POSTGRES_DB: "openmapx" },
      },
      volumes: [
        {
          name: "openmapx-pgdata",
          mountAt: "/var/lib/postgresql",
          backup: true,
          backupMode: "pg_dump",
        },
      ],
    });
    const meta = join(tmp, "apps", "api", "src", "db", "migrations", "meta");
    mkdirSync(meta, { recursive: true });
    writeFileSync(
      join(meta, "_journal.json"),
      JSON.stringify({
        entries: [
          { tag: "0000_baseline", when: 1000 },
          { tag: "0001_database_objects", when: 2000 },
        ],
      }),
    );
    process.env.OPENMAPX_ENABLED_SERVICES = "postgis";
    mockSuccessfulDocker();
    const docker = vi.mocked(execa).getMockImplementation();
    vi.mocked(execa).mockImplementation(((command: string, args: string[], options: unknown) =>
      command === "docker" && args.some((arg) => arg.includes("drizzle.__drizzle_migrations"))
        ? Promise.resolve({ exitCode: 0, stdout: "2000|f|f|\n", stderr: "" })
        : (docker as (...values: unknown[]) => unknown)(command, args, options)) as never);

    const result = await createBackup({ rootDir: tmp, name: "with-schema" });

    expect(result.manifest.release).toBeNull();
    expect(result.manifest.databaseMigration).toEqual({
      tag: "0001_database_objects",
      when: 2000,
    });
    expect(readBackupManifest(join(result.directory, "manifest.json")).databaseMigration).toEqual({
      tag: "0001_database_objects",
      when: 2000,
    });
  });

  it("restores pg_dump volumes while running, then stops and restarts only for tar volumes", async () => {
    const dir = writeBackup("mixed-restore", {
      scope: "services",
      name: "mixed-restore",
      createdAt: "2026-04-19T00:00:00Z",
      services: [{ id: "timeline", version: "2.3.4" }],
      components: [
        {
          kind: "database",
          service: "timeline",
          volume: "openmapx-db",
          file: "timeline__openmapx-db.dump",
          sizeBytes: 0,
          postgresUser: "timeline_2026$archive",
          postgresDb: "timeline_2026$archive",
        },
        {
          kind: "volume",
          service: "timeline",
          volume: "openmapx-files",
          resolvedName: "openmapx_openmapx-files",
          file: "timeline__openmapx-files.tar.gz",
          sizeBytes: 0,
        },
      ],
    });
    writeBackupFiles(dir, {
      "timeline__openmapx-db.dump": "dump",
      "timeline__openmapx-files.tar.gz": "tar",
    });
    mockSuccessfulDocker();

    await restoreBackup(join(tmp, "infra", "docker"), {
      backupId: "mixed-restore",
      stopRunning: true,
      leaveStopped: false,
    });

    const calls = mockedCommandCalls();
    const psql = calls.findIndex(([, args]) => args.includes(" createdb "));
    const stop = calls.findIndex(([, args]) => args.includes(" stop timeline"));
    const tar = calls.findIndex(([, args]) => args.includes("openmapx_openmapx-files:/target"));
    const start = calls.findIndex(([, args]) => args.includes(" start timeline"));

    expect(psql).toBeGreaterThanOrEqual(0);
    expect(stop).toBeGreaterThan(psql);
    expect(tar).toBeGreaterThan(stop);
    expect(start).toBeGreaterThan(tar);
    expect(calls.some(([, args]) => args.includes("-U timeline_2026$archive"))).toBe(true);
  });

  it("keeps the API offline from account-database restore through erasure replay", async () => {
    const dir = writeBackup("protected-restore", {
      scope: "services",
      name: "protected-restore",
      createdAt: new Date().toISOString(),
      services: [{ id: "postgis" }, { id: "timeline" }],
      components: [
        {
          kind: "database",
          service: "postgis",
          volume: "openmapx-pgdata",
          file: "postgis__openmapx-pgdata.dump",
          sizeBytes: 0,
          postgresUser: "postgres",
          postgresDb: "openmapx",
        },
        {
          kind: "volume",
          service: "timeline",
          volume: "openmapx-files",
          resolvedName: "openmapx_openmapx-files",
          file: "timeline__openmapx-files.tar.gz",
          sizeBytes: 0,
        },
      ],
    });
    writeBackupFiles(dir, {
      "postgis__openmapx-pgdata.dump": "dump",
      "timeline__openmapx-files.tar.gz": "tar",
    });
    vi.mocked(execa).mockImplementation(((command: string, args: string[]) => {
      const marker = replayMarkerRead(command, args, "protected-restore");
      if (marker) return marker;
      if (command === "gunzip") {
        return Object.assign(Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }), {
          stdout: Readable.from(["dump"]),
        });
      }
      if (command === "docker" && args.includes("ps")) {
        return Promise.resolve({
          exitCode: 0,
          stdout: '{"Service":"api"}\n{"Service":"postgis"}\n{"Service":"timeline"}\n',
          stderr: "",
        });
      }
      return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
    }) as never);

    await restoreBackup(join(tmp, "infra", "docker"), {
      backupId: "protected-restore",
      stopRunning: true,
      leaveStopped: false,
    });

    const calls = mockedCommandCalls();
    const planned = calls.findIndex(([, args]) => args.includes("rolcanlogin"));
    const stopApi = calls.findIndex(([, args]) => / stop api(?: |$)/.test(args));
    const restore = calls.findIndex(([, args]) => args.includes(" createdb "));
    const replay = calls.findIndex(([, args]) => args.includes(" psql ") && args.includes(" -At "));
    const tar = calls.findIndex(([, args]) => args.includes("openmapx_openmapx-files:/target"));
    const startApi = calls.findIndex(([, args]) => / start api(?: |$)/.test(args));

    // Every database restore is planned before anything is stopped.
    expect(planned).toBeGreaterThanOrEqual(0);
    expect(stopApi).toBeGreaterThan(planned);
    expect(restore).toBeGreaterThan(stopApi);
    expect(tar).toBeGreaterThan(restore);
    expect(replay).toBeGreaterThan(tar);
    expect(startApi).toBeGreaterThan(replay);
    // Erasure replay and job closing, after the volumes, change API tables as
    // the API's role.
    const apiSessions = calls.filter(([, args], index) => index > tar && args.includes(" psql "));
    expect(apiSessions.length).toBeGreaterThanOrEqual(2);
    for (const [, args] of apiSessions) expect(args).toContain("-U openmapx_api");
  });

  it.each([
    ["a role that cannot log in", "1 1 postgres\n0 0 timeline_owner\n", "cannot log in"],
    ["a role the server lacks", "1 1 postgres\n", "a role this server lacks"],
  ])(
    "refuses an archive with an entry of %s before dropping anything",
    async (_case, roles, error) => {
      const dir = writeBackup("refused-owner", {
        scope: "services",
        name: "refused-owner",
        createdAt: new Date().toISOString(),
        services: [{ id: "timeline" }],
        components: [
          {
            kind: "database",
            service: "timeline",
            volume: "openmapx-db",
            file: "timeline__openmapx-db.dump",
            sizeBytes: 0,
            postgresUser: "postgres",
            postgresDb: "timeline",
          },
        ],
      });
      writeBackupFiles(dir, { "timeline__openmapx-db.dump": "archive" });
      vi.mocked(execa).mockImplementation(((command: string, args: string[]) => {
        if (command === "docker" && args.includes("ps")) {
          return Promise.resolve({ exitCode: 0, stdout: '{"Service":"timeline"}\n', stderr: "" });
        }
        if (command === "docker" && args.some((arg) => arg.includes("rolcanlogin"))) {
          return Promise.resolve({ exitCode: 0, stdout: roles, stderr: "" });
        }
        if (command === "docker" && args.includes("--section=pre-data")) {
          return Promise.resolve({
            exitCode: 0,
            stdout: "321; 1259 21090 TABLE app t timeline_owner\n",
            stderr: "",
          });
        }
        return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
      }) as never);
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      await expect(
        restoreBackup(join(tmp, "infra", "docker"), {
          backupId: "refused-owner",
          stopRunning: true,
          leaveStopped: false,
        }),
      ).rejects.toThrow(error);
      errorSpy.mockRestore();
      const calls = mockedCommandCalls().map(([, args]) => args);
      expect(calls.some((args) => args.includes(" dropdb "))).toBe(false);
      expect(calls.some((args) => args.includes("openmapx-restore"))).toBe(false);
    },
  );

  it("keeps the live database and restarts the API when a restore pass fails", async () => {
    const dir = writeBackup("failed-pass", {
      scope: "services",
      name: "failed-pass",
      createdAt: new Date().toISOString(),
      services: [{ id: "postgis" }],
      components: [POSTGIS_DUMP],
    });
    writeBackupFiles(dir, { "postgis.dump": "archive" });
    vi.mocked(execa).mockImplementation(((command: string, args: string[]) => {
      if (command === "docker" && args.includes("ps")) {
        return Promise.resolve({
          exitCode: 0,
          stdout: '{"Service":"api"}\n{"Service":"postgis"}\n',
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
      if (command === "docker" && args.includes("openmapx-restore")) {
        return Promise.resolve({ exitCode: 1, stdout: "", stderr: "permission denied" });
      }
      return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
    }) as never);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      restoreBackup(join(tmp, "infra", "docker"), {
        backupId: "failed-pass",
        stopRunning: true,
        leaveStopped: false,
      }),
    ).rejects.toThrow("permission denied");
    errorSpy.mockRestore();
    const calls = mockedCommandCalls().map(([, args]) => args);
    const failed = calls.findIndex((args) => args.includes("openmapx-restore"));
    expect(
      calls.slice(failed + 1).some((args) => args.endsWith(" --if-exists openmapx__restore")),
    ).toBe(true);
    // No swap transaction follows the failed pass.
    expect(calls.slice(failed + 1).some((args) => args.includes("--single-transaction"))).toBe(
      false,
    );
    expect(calls.some((args) => args.endsWith(" openmapx") && args.includes(" dropdb "))).toBe(
      false,
    );
    expect(calls.findIndex((args) => / start api(?: |$)/.test(args))).toBeGreaterThan(failed);
  });

  it("refuses a plain-SQL database backup before anything is stopped", async () => {
    const dir = writeBackup("plain-platform", {
      scope: "services",
      name: "plain-platform",
      createdAt: new Date().toISOString(),
      services: [{ id: "postgis" }],
      components: [{ ...POSTGIS_DUMP, file: "postgis.sql.gz" }],
    });
    writeFileSync(join(dir, "postgis.sql.gz"), "dump");
    vi.mocked(execa).mockImplementation(((command: string, args: string[]) => {
      if (command === "docker" && args.includes("ps")) {
        return Promise.resolve({
          exitCode: 0,
          stdout: '{"Service":"api"}\n{"Service":"postgis"}\n',
          stderr: "",
        });
      }
      return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
    }) as never);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      restoreBackup(join(tmp, "infra", "docker"), {
        backupId: "plain-platform",
        stopRunning: true,
        leaveStopped: false,
      }),
    ).rejects.toThrow("A database file must end in .dump");
    errorSpy.mockRestore();
    // Refused before anything was stopped: the API keeps serving.
    expect(mockedCommandCalls().some(([, args]) => args.includes(" dropdb "))).toBe(false);
    expect(mockedCommandCalls().some(([, args]) => args.includes(" stop "))).toBe(false);
  });

  it("restarts and probes a mixed-mode database service before delayed erasure replay", async () => {
    const dir = writeBackup("mixed-protected-restore", {
      scope: "services",
      name: "mixed-protected-restore",
      createdAt: new Date().toISOString(),
      services: [{ id: "postgis" }],
      components: [
        POSTGIS_DUMP,
        {
          kind: "volume",
          service: "postgis",
          volume: "postgis-files",
          resolvedName: "openmapx_postgis-files",
          file: "postgis-files.tar.gz",
          sizeBytes: 0,
        },
      ],
    });
    writeBackupFiles(dir, { "postgis.dump": "dump", "postgis-files.tar.gz": "tar" });
    vi.mocked(execa).mockImplementation(((command: string, args: string[]) => {
      const marker = replayMarkerRead(command, args, "mixed-protected-restore");
      if (marker) return marker;
      if (command === "gunzip") {
        return Object.assign(Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }), {
          stdout: Readable.from(["dump"]),
        });
      }
      if (command === "docker" && args.includes("ps")) {
        return Promise.resolve({
          exitCode: 0,
          stdout: '{"Service":"api"}\n{"Service":"postgis"}\n',
          stderr: "",
        });
      }
      return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
    }) as never);

    await restoreBackup(join(tmp, "infra", "docker"), {
      backupId: "mixed-protected-restore",
      stopRunning: true,
      leaveStopped: false,
    });

    const calls = mockedCommandCalls();
    const tar = calls.findIndex(([, args]) => args.includes("openmapx_postgis-files:/target"));
    const restartDatabase = calls.findIndex(
      ([, args], index) => index > tar && args.includes(" start postgis"),
    );
    const ready = calls.findIndex(
      ([, args], index) => index > restartDatabase && args.includes(" pg_isready "),
    );
    const replay = calls.findIndex(
      ([, args], index) => index > ready && args.includes(" psql ") && args.includes(" -At "),
    );
    expect(tar).toBeGreaterThanOrEqual(0);
    expect(restartDatabase).toBeGreaterThan(tar);
    expect(ready).toBeGreaterThan(restartDatabase);
    expect(replay).toBeGreaterThan(ready);
    const readyCall = (
      vi.mocked(execa).mock.calls as unknown as Array<[string, string[], { timeout?: number }]>
    ).find((call) => call[0] === "docker" && call[1].includes("pg_isready"));
    expect(readyCall?.[1]).toEqual(expect.arrayContaining(["-t", "1"]));
    expect(readyCall?.[2]?.timeout).toBe(5_000);
  });

  it("sends erased identities through psql stdin and deletes them as the API role", async () => {
    const dir = writeBackup("stdin-erasure-replay", {
      scope: "services",
      name: "stdin-erasure-replay",
      createdAt: new Date().toISOString(),
      services: [{ id: "postgis" }],
      components: [POSTGIS_DUMP],
    });
    writeBackupFiles(dir, { "postgis.dump": "dump" });
    await appendErasureRequest(
      join(tmp, "infra", "docker", "data", "erasure", "journal.jsonl"),
      ERASURE_KEY,
      "deleted-user",
    );
    vi.mocked(execa).mockImplementation(((
      command: string,
      args: string[],
      options?: { input?: unknown },
    ) => {
      const marker = replayMarkerRead(command, args, "stdin-erasure-replay");
      if (marker) return marker;
      if (command === "gunzip") {
        return Object.assign(Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }), {
          stdout: Readable.from(["dump"]),
        });
      }
      if (command === "docker" && args.includes("ps")) {
        return Promise.resolve({
          exitCode: 0,
          stdout: '{"Service":"api"}\n{"Service":"postgis"}\n',
          stderr: "",
        });
      }
      if (command === "docker" && args.includes("-At")) {
        return Promise.resolve({
          exitCode: 0,
          stdout: '{"id":"deleted-user"}\n',
          stderr: "",
        });
      }
      if (
        command === "docker" &&
        args.includes("psql") &&
        typeof options?.input === "string" &&
        options.input.includes("_openmapx_erasure_subject")
      ) {
        return Promise.resolve({
          exitCode: 23,
          stdout: "",
          stderr: "database rejected deleted-user",
        });
      }
      return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
    }) as never);

    const loggedErrors: string[] = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation((value) => {
      loggedErrors.push(String(value));
    });
    await expect(
      restoreBackup(join(tmp, "infra", "docker"), {
        backupId: "stdin-erasure-replay",
        stopRunning: true,
        leaveStopped: false,
      }),
    ).rejects.toThrow("Unable to replay user erasure (psql exit 23)");
    errorSpy.mockRestore();

    const replayCalls = vi.mocked(execa).mock.calls as unknown as Array<
      [string, string[], { input?: unknown }]
    >;
    const replayCall = replayCalls.find(
      (call) =>
        call[0] === "docker" &&
        Array.isArray(call[1]) &&
        call[1].includes("psql") &&
        !call[1].includes("-At") &&
        typeof call[2]?.input === "string" &&
        call[2].input.includes("_openmapx_erasure_subject"),
    );
    expect(replayCall).toBeDefined();
    expect(replayCall?.[1]).not.toContain("deleted-user");
    // It logs in as the API role, so no superuser session runs the erasure trigger.
    expect(replayCall?.[1].join(" ")).toContain("psql -X -U openmapx_api -d openmapx ");
    // The restored users are listed by id alone; their email is never read.
    const listCall = replayCalls.find(
      (call) => call[0] === "docker" && call[1].some((arg) => arg.includes('FROM "user"')),
    );
    expect(listCall).toBeDefined();
    expect(listCall?.[1].join(" ")).not.toContain("email");
    const stdin = String(replayCall?.[2]?.input);
    // The id travels as COPY data; deleting the row runs the database's erasure trigger.
    expect(stdin).toContain('\ndeleted-user\n\\.\nDELETE FROM "user" restored_user');
    expect(stdin).not.toContain("UPDATE ");
    expect(stdin).not.toContain("verification");
    expect(loggedErrors.join("\n")).not.toContain("deleted-user");
  });

  it("revalidates the journal binding after stopping the API and before replacing the database", async () => {
    const dir = writeBackup("swapped-journal-key", {
      scope: "services",
      name: "swapped-journal-key",
      createdAt: new Date().toISOString(),
      services: [{ id: "postgis" }],
      components: [POSTGIS_DUMP],
    });
    writeBackupFiles(dir, { "postgis.dump": "dump" });
    vi.mocked(execa).mockImplementation(((command: string, args: string[]) => {
      if (command === "docker" && args.includes("ps")) {
        const keyPath = join(tmp, "infra", "docker", "secrets", "erasure-journal-key");
        rmSync(keyPath);
        writeFileSync(
          keyPath,
          Buffer.from("abcdef0123456789abcdef0123456789").toString("base64url"),
          { mode: 0o444 },
        );
        return Promise.resolve({
          exitCode: 0,
          stdout: '{"Service":"api"}\n{"Service":"postgis"}\n',
          stderr: "",
        });
      }
      return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
    }) as never);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      restoreBackup(join(tmp, "infra", "docker"), {
        backupId: "swapped-journal-key",
        stopRunning: true,
        leaveStopped: false,
      }),
    ).rejects.toThrow(/key.*does not match/i);
    errorSpy.mockRestore();
    expect(mockedCommandCalls().some(([, args]) => args.includes(" dropdb "))).toBe(false);
  });
});

// ─── List + format ────────────────────────────────────────────────────────

describe("listBackups", () => {
  it("returns [] when backups dir is empty", () => {
    expect(listBackups({ rootDir: tmp })).toEqual([]);
  });

  it("loads valid manifests, sorts by createdAt", () => {
    writeBackup("a", {
      name: "a",
      createdAt: "2026-04-19T00:00:00Z",
      services: [{ id: "x" }],
      components: [
        { kind: "volume", service: "x", volume: "openmapx-x", file: "x.tar.gz", sizeBytes: 100 },
        { kind: "search-index", file: "search-index.bin", sizeBytes: 23, sha256: "0".repeat(64) },
      ],
    });
    writeBackup("b", {
      name: "b",
      createdAt: "2026-04-18T00:00:00Z",
      services: [],
    });
    const rows = listBackups({ rootDir: tmp });
    expect(rows.map((r) => r.name)).toEqual(["b", "a"]);
    expect(rows[0]?.totalBytes).toBe(0);
    // Every file counts, of a kind this release does not know too.
    expect(rows[1]?.totalBytes).toBe(123);
  });

  it("skips directories without a manifest.json (with warning)", () => {
    mkdirSync(join(tmp, "infra", "docker", "backups", "no-manifest"), { recursive: true });
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    const rows = listBackups({ rootDir: tmp });
    expect(rows).toEqual([]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("formats as a table", () => {
    writeBackup("a", {
      name: "a",
      createdAt: "2026-04-19T00:00:00Z",
      services: [{ id: "x" }],
      components: [
        { kind: "volume", service: "x", volume: "openmapx-x", file: "x.tar.gz", sizeBytes: 2048 },
      ],
    });
    writeFileSync(join(tmp, "infra", "docker", "backups", "a", "x.tar.gz"), Buffer.alloc(2048));
    const out = formatBackupsTable(listBackupInventory({ rootDir: tmp }));
    expect(out).toContain("a");
    expect(out).toContain("Checks");
    expect(out).toContain("2.0 KB");
  });

  it("returns a placeholder string when no backups exist", () => {
    expect(formatBackupsTable({ backups: [], importLeftovers: [] })).toBe("(no backups)");
  });
});

describe("listRunningServices", () => {
  // Real `docker compose ps --format json` output; see the README beside it.
  const captured = (name: string) =>
    readFileSync(
      new URL(`../../core/src/services/__tests__/__fixtures__/compose-ps/${name}`, import.meta.url),
      "utf8",
    );
  const running = (stdout: string) => {
    vi.mocked(execa).mockResolvedValueOnce({ exitCode: 0, stdout, stderr: "" } as never);
    return listRunningServices({ composeArgs: ["compose"], cwd: tmp });
  };

  it.each([["compose-5.6.1.stdout"], ["compose-2.20.3.stdout"]])(
    "reads the services Compose printed in %s",
    async (name) => {
      await expect(running(captured(name))).resolves.toEqual(
        new Set(["crashloop", "web", "worker"]),
      );
    },
  );

  it.each([["compose-5.6.1-empty.stdout"], ["compose-2.20.3-empty.stdout"]])(
    "reads the empty stack in %s as nothing running",
    async (name) => {
      await expect(running(captured(name))).resolves.toEqual(new Set());
    },
  );

  it("refuses output it cannot read instead of reporting nothing running", async () => {
    await expect(running('{"Service":"timeline"}\nnot json\n')).rejects.toThrow(
      /line 2 is not JSON/,
    );
  });
});

// ─── Preflight (restore, no docker) ───────────────────────────────────────

describe("preflightRestore", () => {
  it("loads + filters the manifest by service id", () => {
    writeBackup("snap1", {
      name: "snap1",
      createdAt: "2026-04-19T00:00:00Z",
      services: [{ id: "postgis" }, { id: "tileserver" }],
      components: [
        POSTGIS_DUMP,
        {
          kind: "volume",
          service: "tileserver",
          volume: "openmapx-tiles",
          file: "tiles.tar.gz",
          sizeBytes: 0,
        },
      ],
    });
    const pre = preflightRestore(join(tmp, "infra", "docker"), {
      backupId: "snap1",
      serviceIds: ["postgis"],
    });
    expect(pre.targets).toEqual([
      {
        id: "postgis",
        databases: [expect.objectContaining({ file: "postgis.dump" })],
        volumes: [],
      },
    ]);
    expect(pre.versionError).toBeUndefined();
  });

  it.each([
    [
      "a component of a kind this release does not know",
      {
        components: [
          { kind: "search-index", file: "search-index.bin", sizeBytes: 0, sha256: "0".repeat(64) },
        ],
      },
      "This backup contains components of a kind this release does not know: search-index",
    ],
    ["an unknown scope", { scope: "partial" }, "This backup has an unknown scope: partial"],
  ])(
    "refuses a full restore of a backup with %s, and restores named services",
    (_n, change, error) => {
      writeBackup("later", {
        name: "later",
        createdAt: "2026-04-19T00:00:00Z",
        services: [{ id: "postgis" }],
        ...change,
      });
      expect(() => preflightRestore(join(tmp, "infra", "docker"), { backupId: "later" })).toThrow(
        `${error}. Restore selected services instead.`,
      );
      const pre = preflightRestore(join(tmp, "infra", "docker"), {
        backupId: "later",
        serviceIds: ["postgis"],
      });
      expect(pre.targets.map((target) => target.id)).toEqual(["postgis"]);
      expect(pre.manifest.foreignComponents).toEqual([]);
    },
  );

  function writeCheckoutJournal(entries: Array<{ tag: string; when: number }>): void {
    const meta = join(tmp, "apps", "api", "src", "db", "migrations", "meta");
    mkdirSync(meta, { recursive: true });
    writeFileSync(join(meta, "_journal.json"), JSON.stringify({ entries }), "utf-8");
  }

  it("refuses a database with migrations newer than the running schema", () => {
    writeCheckoutJournal([{ tag: "0000_baseline", when: 1000 }]);
    writeBackup("snap2", {
      scope: "services",
      name: "snap2",
      createdAt: "2026-04-19T00:00:00Z",
      databaseMigration: { tag: "0001_next", when: 2000 },
      services: [{ id: "postgis" }],
    });
    const pre = preflightRestore(join(tmp, "infra", "docker"), { backupId: "snap2" });
    expect(pre.versionError).toMatch(/newer than the running checkout.*0001_next.*0000_baseline/);
  });

  it("accepts a database at or behind the running schema", () => {
    writeCheckoutJournal([
      { tag: "0000_baseline", when: 1000 },
      { tag: "0001_next", when: 2000 },
    ]);
    writeBackup("snap3", {
      scope: "services",
      name: "snap3",
      createdAt: "2026-04-19T00:00:00Z",
      databaseMigration: { tag: "0000_baseline", when: 1000 },
      services: [{ id: "postgis" }],
    });
    expect(
      preflightRestore(join(tmp, "infra", "docker"), { backupId: "snap3" }).versionError,
    ).toBeUndefined();
  });

  it("does not compare schemas when the restore leaves the API database alone", () => {
    writeBackup("snap4", {
      scope: "services",
      name: "snap4",
      createdAt: "2026-04-19T00:00:00Z",
      databaseMigration: { tag: "0001_next", when: 2000 },
      services: [{ id: "postgis" }, { id: "tileserver" }],
    });
    const pre = preflightRestore(join(tmp, "infra", "docker"), {
      backupId: "snap4",
      serviceIds: ["tileserver"],
    });
    expect(pre.versionError).toBeUndefined();
  });

  it("compares with the journal the CLI was built with where there is no checkout", () => {
    // The operations agent mounts no API source; this CLI's own journal stands in.
    writeBackup("snap6", {
      scope: "services",
      name: "snap6",
      createdAt: "2026-04-19T00:00:00Z",
      databaseMigration: { tag: null, when: Number.MAX_SAFE_INTEGER },
      services: [{ id: "postgis" }],
    });
    expect(
      preflightRestore(join(tmp, "infra", "docker"), { backupId: "snap6" }).versionError,
    ).toMatch(new RegExp(`created_at ${Number.MAX_SAFE_INTEGER}`));
  });

  it("rejects an unknown service id in --services", () => {
    writeBackup("snap5", {
      name: "snap5",
      createdAt: "2026-04-19T00:00:00Z",
      services: [{ id: "postgis" }],
    });
    expect(() =>
      preflightRestore(join(tmp, "infra", "docker"), { backupId: "snap5", serviceIds: ["ghost"] }),
    ).toThrow(/does not contain/);
  });

  it("rejects an invalid backup name", () => {
    expect(() => preflightRestore(join(tmp, "infra", "docker"), { backupId: "../etc" })).toThrow(
      /Invalid backup name/,
    );
  });

  it("rejects when manifest.json is missing", () => {
    mkdirSync(join(tmp, "infra", "docker", "backups", "empty"), { recursive: true });
    expect(() => preflightRestore(join(tmp, "infra", "docker"), { backupId: "empty" })).toThrow(
      /not found/,
    );
  });
});

describe("restore data-protection preflight", () => {
  function protectedManifest(createdAt: string): BackupManifest {
    return coreServices.parseBackupManifest(
      formatOneManifest({
        name: "protected",
        createdAt,
        services: [{ id: "postgis" }],
        components: [POSTGIS_DUMP],
      }),
      "test",
    );
  }

  it("reads each host edit even when the shell still has a longer limit", () => {
    const manifest = protectedManifest("2026-07-01T00:00:00.000Z"),
      opts = { rootDir: tmp, now: new Date("2026-08-01T00:00:00.000Z") },
      file = join(tmp, "infra", "docker", ".env");
    writeFileSync(file, "RETENTION_BACKUP_DAYS=60\n");
    expect(() => validateRestoreDataProtection(manifest, opts)).not.toThrow();
    writeFileSync(file, "RETENTION_BACKUP_DAYS=30\n");
    expect(() => validateRestoreDataProtection(manifest, opts)).toThrow(/retention policy/);
    writeFileSync(file, "DOMAIN=maps.example.test\n");
    expect(() => validateRestoreDataProtection(manifest, opts)).toThrow(/retention policy/);
  });

  it("refuses an unsafe host policy before restore or backup effects", async () => {
    const file = join(tmp, "infra", "docker", ".env");
    filesystem.chmodSync(file, 0o660);
    const manifest = protectedManifest("2026-07-01T00:00:00.000Z");
    const opts = { rootDir: tmp, now: new Date("2026-07-02T00:00:00.000Z") };
    expect(() => validateRestoreDataProtection(manifest, opts)).toThrow(/\.env.*group/);
    await expect(createBackup({ rootDir: tmp, name: "unsafe" })).rejects.toThrow(/\.env.*group/);
    expect(execa).not.toHaveBeenCalled();
    expect(existsSync(resolveBackupDir(tmp, "unsafe"))).toBe(false);
  });
  it("accepts an in-policy OpenMapX backup covered by the external journal", () => {
    const journalPath = join(tmp, "infra", "docker", "data", "erasure", "journal.jsonl");
    mkdirSync(join(journalPath, ".."), { recursive: true });
    rmSync(journalPath);
    initializeErasureJournal(journalPath, ERASURE_KEY, new Date("2026-08-01T00:00:00.000Z"));
    expect(() =>
      validateRestoreDataProtection(protectedManifest("2026-08-02T00:00:00.000Z"), {
        rootDir: tmp,
        retentionDays: 30,
        now: new Date("2026-08-31T00:00:00.000Z"),
      }),
    ).not.toThrow();
  });

  it("still requires erasure coverage when resuming an expired revert backup", () => {
    const opts = {
      rootDir: tmp,
      retentionDays: 30,
      now: new Date("2026-08-31T00:00:00.000Z"),
      requiredRevertBackup: "protected",
    };
    expect(() =>
      validateRestoreDataProtection(protectedManifest("2026-07-01T00:00:00.000Z"), opts),
    ).not.toThrow();
    expect(() =>
      validateRestoreDataProtection(protectedManifest("1999-07-01T00:00:00.000Z"), opts),
    ).toThrow(/coverage/i);
    expect(() =>
      validateRestoreDataProtection(protectedManifest("2026-07-01T00:00:00.000Z"), {
        ...opts,
        requiredRevertBackup: "another",
      }),
    ).toThrow(/retention/i);
  });

  it("rejects expired backups and backups predating journal coverage", () => {
    const journalPath = join(tmp, "infra", "docker", "data", "erasure", "journal.jsonl");
    mkdirSync(join(journalPath, ".."), { recursive: true });
    rmSync(journalPath);
    initializeErasureJournal(journalPath, ERASURE_KEY, new Date("2026-08-01T00:00:00.000Z"));
    expect(() =>
      validateRestoreDataProtection(protectedManifest("2026-07-01T00:00:00.000Z"), {
        rootDir: tmp,
        retentionDays: 30,
        now: new Date("2026-08-31T00:00:00.000Z"),
      }),
    ).toThrow(/retention/i);
    expect(() =>
      validateRestoreDataProtection(protectedManifest("2026-07-31T23:59:59.000Z"), {
        rootDir: tmp,
        retentionDays: 90,
        now: new Date("2026-08-31T00:00:00.000Z"),
      }),
    ).toThrow(/coverage/i);
  });

  it("stops every running client of the platform database while it is restored", () => {
    expect(
      requiredDependentStops(
        protectedManifest("2026-08-02T00:00:00.000Z"),
        new Set(["api", "data-manager", "martin", "postgis"]),
      ),
    ).toEqual(["api", "data-manager", "martin"]);
    expect(
      requiredDependentStops(
        protectedManifest("2026-08-02T00:00:00.000Z"),
        new Set(["api", "postgis"]),
      ),
    ).toEqual(["api"]);
    expect(
      requiredDependentStops(
        { ...protectedManifest("2026-08-02T00:00:00.000Z"), components: [] },
        new Set(["api"]),
      ),
    ).toEqual([]);
  });

  it("stops every built-in service whose manifest connects it to the platform database", () => {
    const clients = coreServices
      .findServiceManifestDirs(join(import.meta.dirname, "..", "..", "..", "services"))
      .flatMap((directory) => {
        const manifest = JSON.parse(readFileSync(join(directory, "service.json"), "utf8")) as {
          id: string;
          container: { environment?: Record<string, string> };
        };
        const url = manifest.container.environment?.DATABASE_URL ?? "";
        return /^postgres(?:ql)?:\/\/.+\/openmapx$/.test(url) ? [manifest.id] : [];
      });
    expect(clients).toContain(coreServices.CORE_SERVICE_ID.api);
    expect(
      requiredDependentStops(
        protectedManifest("2026-08-02T00:00:00.000Z"),
        new Set(clients),
      ).sort(),
    ).toEqual([...clients].sort());
  });
});

describe("restore erasure replay", () => {
  it("deletes only restored users named by pseudonymous journal requests", async () => {
    const journalPath = join(tmp, "infra", "docker", "data", "erasure", "journal.jsonl");
    const key = Buffer.from("0123456789abcdef0123456789abcdef");
    await appendErasureRequest(journalPath, key, "deleted-user");
    const erased: string[] = [];

    const count = await replayErasureRequests({
      journalPath,
      key,
      listUsers: async () => [{ id: "active-user" }, { id: "deleted-user" }],
      eraseUser: async (user) => {
        erased.push(user.id);
      },
    });

    expect(count).toBe(1);
    expect(erased).toEqual(["deleted-user"]);
  });

  it("rejects a mismatched key before enumerating even an empty restored database", async () => {
    const journalPath = join(tmp, "infra", "docker", "data", "erasure", "journal.jsonl");
    const listUsers = vi.fn(async () => []);

    await expect(
      replayErasureRequests({
        journalPath,
        key: Buffer.from("abcdef0123456789abcdef0123456789"),
        listUsers,
        eraseUser: async () => {},
      }),
    ).rejects.toThrow(/key.*does not match/i);
    expect(listUsers).not.toHaveBeenCalled();
  });
});

// ─── Delete ──────────────────────────────────────────────────────────────

describe("deleteBackup", () => {
  it("removes the backup directory", () => {
    writeBackup("doomed", { name: "doomed", createdAt: "2026-04-19T00:00:00Z", services: [] });
    expect(() => deleteBackup({ rootDir: tmp, name: "doomed" })).not.toThrow();
    expect(existsSync(join(tmp, "infra", "docker", "backups", "doomed"))).toBe(false);
  });

  it("throws when the backup does not exist", () => {
    expect(() => deleteBackup({ rootDir: tmp, name: "ghost" })).toThrow(/not found/);
  });

  it("rejects an invalid backup name (defense in depth)", () => {
    expect(() => deleteBackup({ rootDir: tmp, name: "../../etc" })).toThrow(/Invalid backup name/);
  });

  it("refuses to wipe the backups root itself (e.g. name '.')", () => {
    writeBackup("keep", { name: "keep", createdAt: "2026-04-19T00:00:00Z", services: [] });
    const backupsRoot = join(tmp, "infra", "docker", "backups");
    expect(() => deleteBackup({ rootDir: tmp, name: "." })).toThrow(/Invalid backup name/);
    expect(existsSync(backupsRoot)).toBe(true);
    expect(existsSync(join(backupsRoot, "keep"))).toBe(true);
  });
});

describe("backup create command", () => {
  class CliExit extends Error {
    constructor(readonly code: number) {
      super(`exit ${code}`);
    }
  }

  function embeddedManifests(inAgent: boolean): void {
    vi.mocked(runsInAgent).mockReturnValue(inAgent);
  }

  async function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const program = new Command();
    program.exitOverride();
    program.configureOutput({
      writeOut: (str) => {
        stdout.push(str);
      },
      writeErr: (str) => {
        stderr.push(str);
      },
    });
    registerBackupCommands(program);
    const logSpy = vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      stdout.push(`${parts.map(String).join(" ")}\n`);
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      stderr.push(`${parts.map(String).join(" ")}\n`);
    });
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new CliExit(code ?? 0);
    }) as never);
    try {
      await program.parseAsync(["node", "openmapx", ...args]);
      return { code: 0, stdout: stdout.join(""), stderr: stderr.join("") };
    } catch (error) {
      if (error instanceof CliExit) {
        return { code: error.code, stdout: stdout.join(""), stderr: stderr.join("") };
      }
      if (error && typeof error === "object" && "exitCode" in error) {
        return {
          code: Number((error as { exitCode: number }).exitCode),
          stdout: stdout.join(""),
          stderr: stderr.join(""),
        };
      }
      throw error;
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
      exitSpy.mockRestore();
    }
  }

  it("does not expose scheduled backup execution inside the agent", async () => {
    embeddedManifests(true);
    expect(await runCli(["backup", "run-due"])).toMatchObject({
      code: 1,
      stderr: expect.stringContaining("runs on the host only"),
    });
  });

  it("backs up only the services --services names", async () => {
    writeManifest("postgis", {
      ...baseService,
      id: "postgis",
      container: {
        ...baseService.container,
        environment: { POSTGRES_USER: "postgres", POSTGRES_DB: "openmapx" },
      },
      volumes: [
        {
          name: "openmapx-pgdata",
          mountAt: "/var/lib/postgresql",
          backup: true,
          backupMode: "pg_dump",
        },
      ],
    });
    writeManifest("redis", {
      ...baseService,
      id: "redis",
      volumes: [{ name: "openmapx-redis", mountAt: "/data", backup: true, backupMode: "tar" }],
    });
    vi.stubEnv("OPENMAPX_ROOT_DIR", tmp);
    vi.stubEnv("OPENMAPX_ENABLED_SERVICES", "postgis,redis");
    vi.mocked(pgDumpToFile).mockImplementation(async (_ctx, _service, _user, _db, output) => {
      writeFileSync(output, gzipSync("dump"));
    });
    vi.mocked(execa).mockImplementation(((command: string, args: string[]) =>
      command === "docker" && args.some((arg) => arg.includes("drizzle.__drizzle_migrations"))
        ? Promise.resolve({ exitCode: 0, stdout: "1000|f|f|\n", stderr: "" })
        : Promise.resolve({ exitCode: 0, stdout: "", stderr: "" })) as never);
    try {
      const result = await runCli([
        "backup",
        "create",
        "--name",
        "pre-update-1",
        "--services",
        "postgis",
      ]);
      expect(result.code).toBe(0);
      const manifest = readBackupManifest(
        join(tmp, "infra", "docker", "backups", "pre-update-1", "manifest.json"),
      );
      expect(manifest.scope).toBe("services");
      expect(manifest.labels).toEqual({});
      expect(manifest.services.map((service) => service.id)).toEqual(["postgis"]);
      expect(pgDumpToFile).toHaveBeenCalledTimes(1);
      expect(tarVolumeToFile).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("backs up the database before an extension update, labelled for the extension", async () => {
    writeManifest("postgis", {
      ...baseService,
      id: "postgis",
      container: {
        ...baseService.container,
        environment: { POSTGRES_USER: "postgres", POSTGRES_DB: "openmapx" },
      },
      volumes: [
        {
          name: "openmapx-pgdata",
          mountAt: "/var/lib/postgresql",
          backup: true,
          backupMode: "pg_dump",
        },
      ],
    });
    vi.stubEnv("OPENMAPX_ROOT_DIR", tmp);
    vi.stubEnv("OPENMAPX_ENABLED_SERVICES", "postgis");
    vi.mocked(pgDumpToFile).mockImplementation(async (_ctx, _service, _user, _db, output) => {
      writeFileSync(output, gzipSync("dump"));
    });
    vi.mocked(execa).mockImplementation(((command: string, args: string[]) =>
      command === "docker" && args.some((arg) => arg.includes("drizzle.__drizzle_migrations"))
        ? Promise.resolve({ exitCode: 0, stdout: "1000|f|f|\n", stderr: "" })
        : Promise.resolve({ exitCode: 0, stdout: "", stderr: "" })) as never);
    try {
      const created = await createBackup(extensionBackupOptions("maps", [], tmp));
      expect(created.name).toMatch(/^pre-extension-update-maps-\d{4}-\d{2}-\d{2}T/);
      expect(created.manifest.scope).toBe("services");
      expect(created.manifest.labels).toEqual({
        "openmapx.purpose": "pre-extension-update",
        "openmapx.extension": "maps",
      });
      expect(created.manifest.services.map((service) => service.id)).toEqual(["postgis"]);
      // The store lock is released once the backup is written.
      expect(existsSync(coreServices.backupStoreLockPath(join(tmp, "infra", "docker")))).toBe(
        false,
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("adds the extension's enabled services that flag a volume for backup", () => {
    const service = (id: string, extensionId: string | null, backup: boolean) => ({
      manifest: { id, volumes: [{ backup }] },
      ...(extensionId === null ? {} : { extension: { id: extensionId } }),
    });
    expect(
      extensionBackupServiceIds(
        [
          service("maps-db", "maps", true),
          service("maps-cache", "maps", false),
          service("wx-db", "wx", true),
          service("redis", null, true),
          service("maps-tiles", "maps", true),
        ],
        "maps",
      ),
    ).toEqual(["maps-db", "maps-tiles"]);
  });

  it("the host backup restore command holds the store lock across restoreBackup", async () => {
    writeManifest("postgis", { ...baseService, id: "postgis" });
    const infraDir = join(tmp, "infra", "docker");
    vi.stubEnv("OPENMAPX_ROOT_DIR", tmp);
    let sawLock = false;
    vi.mocked(restoreBackup).mockImplementationOnce(async (calledInfraDir, input) => {
      expect(calledInfraDir).toBe(infraDir);
      expect(input).toEqual({
        backupId: "pre-update-1",
        serviceIds: undefined,
        stopRunning: false,
        leaveStopped: false,
      });
      sawLock = existsSync(coreServices.backupStoreLockPath(infraDir));
      return { stopped: [] };
    });
    try {
      const result = await runCli(["backup", "restore", "pre-update-1"]);
      expect(result).toEqual({ code: 0, stdout: "", stderr: "" });
      expect(sawLock).toBe(true);
      expect(existsSync(coreServices.backupStoreLockPath(infraDir))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("the agent-invoked backup restore command is refused before the store lock and the restore", async () => {
    vi.stubEnv("OPENMAPX_ROOT_DIR", tmp);
    embeddedManifests(true);
    vi.stubEnv("OPENMAPX_CONTROL_EXECUTION", "{}");
    vi.stubEnv("OPENMAPX_BACKUP_STORE_LOCK_HELD", "1");
    const lock = spyOnStoreLock();
    try {
      const result = await runCli([
        "backup",
        "restore",
        "pre-update-1",
        "--services",
        "postgis",
        "--stop-running",
        "--leave-stopped",
      ]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(
        "openmapx backup restore runs on the host only, never in the operations agent.",
      );
      expect(restoreBackup).not.toHaveBeenCalled();
      expect(lock.calls()).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  function spyOnStoreLock() {
    storeLock.calls = 0;
    storeLock.effects.length = 0;
    return {
      calls: () => storeLock.calls,
      heldDuringEffect: () => storeLock.effects.length > 0 && storeLock.effects.every(Boolean),
    };
  }

  const recordEffect = () => {
    storeLock.effects.push(storeLock.depth > 0);
  };

  /** A host whose only backup-enabled service is the platform database. */
  function platformDatabaseOnly(dump: () => Promise<void> = async () => {}): void {
    writeManifest("postgis", {
      ...baseService,
      id: "postgis",
      container: {
        ...baseService.container,
        environment: { POSTGRES_USER: "postgres", POSTGRES_DB: "openmapx" },
      },
      volumes: [
        {
          name: "openmapx-pgdata",
          mountAt: "/var/lib/postgresql",
          backup: true,
          backupMode: "pg_dump",
        },
      ],
    });
    vi.stubEnv("OPENMAPX_ROOT_DIR", tmp);
    vi.stubEnv("OPENMAPX_ENABLED_SERVICES", "postgis");
    vi.mocked(pgDumpToFile).mockImplementation(async (_ctx, _service, _user, _db, output) => {
      recordEffect();
      await dump();
      writeFileSync(output, gzipSync("dump"));
    });
    vi.mocked(execa).mockImplementation(((command: string, args: string[]) =>
      command === "docker" && args.some((arg) => arg.includes("drizzle.__drizzle_migrations"))
        ? Promise.resolve({ exitCode: 0, stdout: "1000|f|f|\n", stderr: "" })
        : Promise.resolve({ exitCode: 0, stdout: "", stderr: "" })) as never);
  }

  /** A backup of the platform database whose file matches its manifest. */
  function intactBackup(
    name: string,
    fields: Record<string, unknown> = {},
    createdAt = new Date().toISOString(),
  ): string {
    const dir = writeBackup(name, {
      name,
      createdAt,
      services: [{ id: "postgis" }],
      components: [POSTGIS_DUMP],
      ...fields,
    });
    writeBackupFiles(dir, { "postgis.dump": "dump" });
    return dir;
  }

  it("uses the deployment file for default pruning even with a longer shell limit", async () => {
    vi.stubEnv("OPENMAPX_ROOT_DIR", tmp);
    try {
      writeFileSync(join(tmp, "infra", "docker", ".env"), "RETENTION_BACKUP_DAYS=7\n");
      const old = intactBackup("old", {}, new Date(Date.now() - 14 * 86_400_000).toISOString());
      const recent = intactBackup("recent");
      expect(await runCli(["backup", "prune"])).toMatchObject({ code: 0 });
      expect(existsSync(old)).toBe(false);
      expect(existsSync(recent)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  /** Records each removal under the backups directory as an effect. */
  function observeRemovals(): () => void {
    const nativeRm = filesystem.rmSync;
    const backupsRoot = join(tmp, "infra", "docker", "backups");
    const spy = vi.spyOn(filesystem, "rmSync").mockImplementation((path, options) => {
      if (String(path).startsWith(backupsRoot)) recordEffect();
      return nativeRm(path, options);
    });
    syncBuiltinESMExports();
    return () => {
      spy.mockRestore();
      syncBuiltinESMExports();
    };
  }

  it.each<[string, () => void]>([
    ["create --services postgis", () => platformDatabaseOnly()],
    [
      "restore b1",
      () => {
        intactBackup("b1");
        vi.mocked(restoreBackup).mockImplementationOnce(async () => {
          recordEffect();
          return { stopped: [] };
        });
      },
    ],
    ["delete b1", () => intactBackup("b1")],
    ["prune --retention-days 1", () => intactBackup("b1", {}, "2020-01-01T00:00:00.000Z")],
    ["verify b1", () => intactBackup("b1")],
  ])("holds the store lock for `backup %s`", async (command, arrange) => {
    writeManifest("postgis", { ...baseService, id: "postgis" });
    vi.stubEnv("OPENMAPX_ROOT_DIR", tmp);
    const restoreRemovals = observeRemovals();
    try {
      arrange();
      const lock = spyOnStoreLock();
      const result = await runCli(["backup", ...command.split(" ")]);
      expect(result.code).toBe(0);
      expect(lock.calls()).toBe(1);
      expect(lock.heldDuringEffect()).toBe(true);
      expect(existsSync(coreServices.backupStoreLockPath(join(tmp, "infra", "docker")))).toBe(
        false,
      );
    } finally {
      restoreRemovals();
      vi.unstubAllEnvs();
    }
  });

  it.each([false, true])(
    "checks update records under the store lock before a dump (agent %s)",
    async (agent) => {
      const infraDir = join(tmp, "infra", "docker");
      platformDatabaseOnly();
      embeddedManifests(agent);
      mkdirSync(join(infraDir, "backups"), { recursive: true, mode: 0o700 });
      const seen: number[] = [];
      const read = vi.spyOn(coreServices, "openReleaseUpdate").mockImplementation(() => {
        seen.push(storeLock.depth);
        throw new Error("unreadable update");
      });
      try {
        const create = () =>
          runCli(["backup", "create", "--name", "daily", "--services", "postgis"]);
        if (agent) vi.stubEnv("OPENMAPX_BACKUP_STORE_LOCK_HELD", "1");
        const result = await (agent
          ? coreServices.withBackupStoreLock(infraDir, create)
          : create());
        expect(seen).toEqual([1]);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("the release update records cannot be read");
        expect(vi.mocked(pgDumpToFile)).not.toHaveBeenCalled();
        expect(existsSync(join(infraDir, "backups", "daily"))).toBe(false);
      } finally {
        read.mockRestore();
        vi.unstubAllEnvs();
      }
    },
  );

  it("does not take the lock twice when the agent says it holds it", async () => {
    intactBackup("b1");
    vi.stubEnv("OPENMAPX_ROOT_DIR", tmp);
    embeddedManifests(true);
    process.env.OPENMAPX_BACKUP_STORE_LOCK_HELD = "1";
    try {
      const lock = spyOnStoreLock();
      expect((await runCli(["backup", "delete", "b1"])).code).toBe(0);
      expect(lock.calls()).toBe(0);
      expect(existsSync(join(tmp, "infra", "docker", "backups", "b1"))).toBe(false);
      // No process the command starts inherits the flag.
      expect(process.env.OPENMAPX_BACKUP_STORE_LOCK_HELD).toBeUndefined();
    } finally {
      delete process.env.OPENMAPX_BACKUP_STORE_LOCK_HELD;
      vi.unstubAllEnvs();
    }
  });

  it("takes the lock on the host even when the lock-held flag is inherited", async () => {
    intactBackup("b1");
    vi.stubEnv("OPENMAPX_ROOT_DIR", tmp);
    embeddedManifests(false);
    process.env.OPENMAPX_BACKUP_STORE_LOCK_HELD = "1";
    try {
      const lock = spyOnStoreLock();
      expect((await runCli(["backup", "delete", "b1"])).code).toBe(0);
      expect(lock.calls()).toBe(1);
      expect(process.env.OPENMAPX_BACKUP_STORE_LOCK_HELD).toBeUndefined();
    } finally {
      delete process.env.OPENMAPX_BACKUP_STORE_LOCK_HELD;
      vi.unstubAllEnvs();
    }
  });

  it("takes the lock inside the agent when the agent does not say it holds it", async () => {
    intactBackup("b1");
    vi.stubEnv("OPENMAPX_ROOT_DIR", tmp);
    embeddedManifests(true);
    vi.stubEnv("OPENMAPX_CONTROL_EXECUTION", "{}");
    try {
      const lock = spyOnStoreLock();
      expect((await runCli(["backup", "verify", "b1"])).code).toBe(0);
      expect(lock.calls()).toBe(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  /**
   * Runs several commands at once in one process, each on its own program,
   * and returns each exit code with the combined error output.
   */
  async function runConcurrently(
    commands: Array<{ args: string[]; started?: Promise<void> }>,
  ): Promise<{ codes: number[]; stderr: string }> {
    const stderr: string[] = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
      stderr.push(`${parts.map(String).join(" ")}\n`);
    });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new CliExit(code ?? 0);
    }) as never);
    try {
      const codes = await Promise.all(
        commands.map(async ({ args, started }) => {
          await started;
          const program = new Command();
          program.exitOverride();
          registerBackupCommands(program);
          try {
            await program.parseAsync(["node", "openmapx", ...args]);
            return 0;
          } catch (error) {
            if (error instanceof CliExit) return error.code;
            throw error;
          }
        }),
      );
      return { codes, stderr: stderr.join("") };
    } finally {
      errSpy.mockRestore();
      logSpy.mockRestore();
      exitSpy.mockRestore();
    }
  }

  it("lets only one of two concurrent creates at 511 backups pass the room check", async () => {
    const backupsRoot = join(tmp, "infra", "docker", "backups");
    for (let index = 0; index < 511; index++) mkdirSync(join(backupsRoot, `b-${index}`));
    platformDatabaseOnly(() => new Promise((resolve) => setTimeout(resolve, 50)));
    try {
      const { codes, stderr } = await runConcurrently([
        { args: ["backup", "create", "--name", "c1", "--services", "postgis"] },
        { args: ["backup", "create", "--name", "c2", "--services", "postgis"] },
      ]);
      expect([...codes].sort()).toEqual([0, 1]);
      expect(stderr).toContain("The backup store already holds 512 backups");
      expect(
        ["c1", "c2"].filter((name) => existsSync(join(backupsRoot, name, "manifest.json"))),
      ).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("serialises a host restore behind a host create that holds the store", async () => {
    intactBackup("b1");
    const order: string[] = [];
    let dumping!: () => void;
    const dumpStarted = new Promise<void>((resolve) => {
      dumping = resolve;
    });
    platformDatabaseOnly(async () => {
      order.push("create dumping");
      dumping();
      await new Promise((resolve) => setTimeout(resolve, 200));
      order.push("create dumped");
    });
    vi.mocked(restoreBackup).mockImplementationOnce(async () => {
      order.push("restore");
      return { stopped: [] };
    });
    try {
      const { codes } = await runConcurrently([
        { args: ["backup", "create", "--name", "c1", "--services", "postgis"] },
        { args: ["backup", "restore", "b1"], started: dumpStarted },
      ]);
      expect(codes).toEqual([0, 0]);
      expect(order).toEqual(["create dumping", "create dumped", "restore"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("prints purpose, scope, release and checks as JSON, then corrupt entries and import leftovers", async () => {
    const infraDir = join(tmp, "infra", "docker");
    const dir = intactBackup(
      "b1",
      { labels: { "openmapx.purpose": "scheduled" } },
      "2026-12-01T03:00:00.000Z",
    );
    await recordBackupIntegrity(infraDir, readBackupManifest(join(dir, "manifest.json")), true);
    mkdirSync(join(infraDir, "backups", "no-manifest"));
    mkdirSync(join(infraDir, "backups", "broken"));
    writeFileSync(join(infraDir, "backups", "broken", "manifest.json"), "{");
    const missing = intactBackup("missing-file");
    rmSync(join(missing, "postgis.dump"));
    mkdirSync(join(infraDir, "backups", ".import-0123456789abcdef"));
    vi.stubEnv("OPENMAPX_ROOT_DIR", tmp);
    try {
      const result = await runCli(["backup", "list", "--json"]);
      expect(result.code).toBe(0);
      const out = JSON.parse(result.stdout);
      expect(out.backups[0]).toEqual({
        name: "b1",
        createdAt: "2026-12-01T03:00:00.000Z",
        expiresAt: expect.any(String),
        purpose: "scheduled",
        scope: "instance",
        totalBytes: 4,
        release: null,
        checks: {
          integrity: { at: expect.any(String), ok: true },
          restoreTest: null,
        },
      });
      expect(
        out.backups
          .slice(1)
          .map((entry: { name: string; corruptReason?: string }) => [
            entry.name,
            entry.corruptReason,
          ]),
      ).toEqual([
        ["missing-file", "missing_file"],
        ["broken", "invalid_manifest"],
        ["no-manifest", "missing_manifest"],
      ]);
      expect(out.importLeftovers).toEqual([".import-0123456789abcdef"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("lists a symlink or a file with a backup's name as an unsafe entry, as the agent does", async () => {
    const infraDir = join(tmp, "infra", "docker");
    const real = intactBackup("b1");
    symlinkSync(real, join(infraDir, "backups", "linked"));
    writeFileSync(join(infraDir, "backups", "plain-file"), "x");
    writeFileSync(join(infraDir, "backups", "not a backup name"), "x");
    vi.stubEnv("OPENMAPX_ROOT_DIR", tmp);
    try {
      const json = await runCli(["backup", "list", "--json"]);
      expect(json.code).toBe(0);
      expect(
        JSON.parse(json.stdout).backups.map((entry: { name: string; corruptReason?: string }) => [
          entry.name,
          entry.corruptReason,
        ]),
      ).toEqual([
        ["b1", undefined],
        ["linked", "unsafe_entry"],
        ["plain-file", "unsafe_entry"],
      ]);
      const text = await runCli(["backup", "list"]);
      expect(text.stdout).toContain("Corrupt: linked (unsafe_entry)");
      expect(text.stdout).toContain("Corrupt: plain-file (unsafe_entry)");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("lists purpose, scope and checks in the table, and corrupt entries and import leftovers after it", async () => {
    const infraDir = join(tmp, "infra", "docker");
    const dir = intactBackup(
      "b1",
      { labels: { "openmapx.purpose": "scheduled" } },
      "2026-12-01T03:00:00.000Z",
    );
    await recordBackupIntegrity(infraDir, readBackupManifest(join(dir, "manifest.json")), true);
    mkdirSync(join(infraDir, "backups", "no-manifest"));
    mkdirSync(join(infraDir, "backups", ".import-0123456789abcdef"));
    vi.stubEnv("OPENMAPX_ROOT_DIR", tmp);
    try {
      const result = await runCli(["backup", "list"]);
      expect(result.code).toBe(0);
      const [header, ...rest] = result.stdout.split("\n");
      expect(header).toMatch(/Name\s+Created\s+Purpose\s+Scope\s+Size\s+Checks/);
      const row = rest.find((line) => line.startsWith("b1"));
      expect(row).toMatch(/scheduled\s+instance\s+4 B\s+integrity ok/);
      const table = result.stdout.indexOf("b1");
      expect(result.stdout.indexOf("no-manifest (missing_manifest)")).toBeGreaterThan(table);
      expect(result.stdout.indexOf(".import-0123456789abcdef")).toBeGreaterThan(table);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("verifies a backup and fails naming what does not match", async () => {
    const dir = intactBackup("b1");
    vi.stubEnv("OPENMAPX_ROOT_DIR", tmp);
    try {
      expect(await runCli(["backup", "verify", "b1"])).toMatchObject({
        code: 0,
        stdout: expect.stringContaining("Backup b1 is intact"),
      });
      writeFileSync(join(dir, "postgis.dump"), "pump");
      expect(await runCli(["backup", "verify", "b1"])).toMatchObject({
        code: 1,
        stderr: expect.stringContaining("postgis.dump"),
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
