import { createHash, randomUUID } from "node:crypto";
import filesystem, {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as control from "@openmapx/core/build-artifacts";
import { appendErasureRequest } from "@openmapx/core/erasure-journal";
import { services as coreServices } from "@openmapx/core/server";
import type { measureStorage } from "@openmapx/core/storage";
import { Command } from "commander";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { heldTargets } from "../../core/src/build-artifacts/__fixtures__/held-targets";
import {
  assertBackupPreflight,
  BackupPreflightError,
  createBackup,
  discoverBackupableServices,
  prepareExtensionBackup,
  pruneExpiredBackups,
  recoverExtensionBackup,
  registerBackupCommands,
  verifyBackup,
} from "../src/commands/backup";
import {
  BackupWriterUnresolvedError,
  pgDumpToFile,
  tarVolumeToFile,
} from "../src/commands/backup-processes";
import { readBackupManifest } from "../src/lib/backup-common";
import { restoreBackup } from "../src/lib/backup-restore";
import { hostLeases, runDueBackup } from "../src/lib/backup-schedule";
import { databaseClientExec } from "../src/lib/database-session";
import { currentHostLease, withHostTargets } from "../src/lib/host-effect";
import { copyFormatOneFixture, formatOneManifest } from "./helpers/backup-manifest";
import { RECOVERY_KIT_TEST_KEYS, writeRecoveryKitSources } from "./helpers/recovery-kit-sources";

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

const GiB = 2 ** 30;
const HELPER = `ghcr.io/openmapx/cli@sha256:${"a".repeat(64)}`;

/** Writes an archive as the helper's writer would and returns what it reports. */
function syntheticArchive(directory: string, name: string) {
  const bytes = Buffer.from("synthetic archive");
  writeFileSync(join(directory, name), bytes, { mode: 0o600 });
  return { sizeBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

let root: string;
let events: string[];
/** Each dump, stop, archive and start, with the targets leased while it ran. */
let steps: string[];
let failedStops: Set<string>;
let failedStarts: Map<string, number>;
let failedArchives: Set<string>;
/** Docker reports these as running, beside the services a backup leases. */
let runningDatabases: string[];

const infraDir = () => join(root, "infra/docker");
const held = () => heldTargets(infraDir());
const step = (name: string) => steps.push(`${name}[${held().join(",")}]`);
const leaseOf = (target: string) =>
  control
    .openLeaseStore({ directory: control.leaseStoreDirectory(infraDir()), purpose: "test" })
    .list()
    .find((lease) => lease.targets.includes(target));

/** Another execution's lease on `targets`; the returned function settles and releases it. */
async function holdTargets(targets: string[], kind: string) {
  const owner = {
    executor: "data-manager" as const,
    principal: "api" as const,
    executionId: randomUUID(),
    operationKey: `opk1_${randomUUID().replaceAll("-", "")}`,
    operationFingerprint: "a".repeat(64),
    fingerprint: "b".repeat(64),
    deadlineAt: Date.now() + 60_000,
  };
  const backend = control.localLeaseBackend(
    control.openLeaseStore({ directory: control.leaseStoreDirectory(infraDir()), purpose: "test" }),
  );
  const { leaseId } = await backend.acquire({ owner, ownerKind: kind, targets });
  return async () => {
    await backend.settle({
      leaseId,
      key: null,
      settlement: {
        identity: owner,
        outcome: "committed",
        publication: "committed",
        terminalReceiptDigest: "c".repeat(64),
      },
    });
    await backend.release({ leaseId });
  };
}

/** The platform database, dumped, and two services archived with tar. */
function dumpAndTwoTarServices(
  state: {
    fenceHeld: boolean;
    replayPending: boolean;
    installedExtensions?: Array<{ id: string; version: string }>;
  } = { fenceHeld: false, replayPending: false },
) {
  service("postgis", {
    backupMode: "pg_dump",
    environment: { POSTGRES_USER: "postgres", POSTGRES_DB: "openmapx" },
  });
  service("dawarich");
  service("traefik");
  vi.stubEnv("OPENMAPX_ENABLED_SERVICES", "postgis,dawarich,traefik");
  const normal = vi.mocked(execa).getMockImplementation();
  if (!normal) throw Error("Missing Docker fixture");
  const flag = (value: boolean) => (value ? "t" : "f");
  const hex = (value: string) => Buffer.from(value, "utf8").toString("hex");
  const extensions = (state.installedExtensions ?? [])
    .map(({ id, version }) => `${hex(id)}:${hex(version)}`)
    .join(",");
  vi.mocked(execa).mockImplementation(((command: string, args: string[], options: unknown) => {
    if (command === "docker" && args.some((arg) => arg.includes("drizzle.__drizzle_migrations"))) {
      events.push("database-state");
      return Promise.resolve({
        exitCode: 0,
        stdout: `2000|${flag(state.fenceHeld)}|${flag(state.replayPending)}|${extensions}\n`,
        stderr: "",
      });
    }
    return Reflect.apply(normal, undefined, [command, args, options]);
  }) as never);
}

/** The platform database's state as the backup's one read reports it. */
const databaseState = (state: { fenceHeld: boolean; replayPending: boolean }) =>
  dumpAndTwoTarServices(state);

/** A valid earlier backup whose files total `totalBytes`, as its manifest records them. */
function writeValidBackup(
  name: string,
  input: { scope: "instance" | "services"; totalBytes: number },
) {
  writeManifestFixture(
    name,
    formatOneManifest({
      name,
      createdAt: "2026-12-01T04:23:00.000Z",
      scope: input.scope,
      services: [{ id: "postgis", version: "1.0.0" }],
      components: [
        {
          kind: "volume",
          service: "postgis",
          volume: "openmapx-postgis-data",
          resolvedName: "fixture_openmapx-postgis-data",
          file: "postgis__openmapx-postgis-data.tar.gz",
          sizeBytes: input.totalBytes,
          sha256: "a".repeat(64),
        },
      ],
      componentOrder: ["postgis__openmapx-postgis-data.tar.gz"],
    }),
  );
}

function service(
  id: string,
  options: {
    backup?: boolean;
    backupMode?: "tar" | "pg_dump";
    environment?: Record<string, string>;
  } = {},
) {
  mkdirSync(join(root, "services", id), { recursive: true });
  writeFileSync(
    join(root, "services", id, "service.json"),
    JSON.stringify({
      id,
      name: id,
      version: "1.0.0",
      quality: "built-in",
      container: {
        image: "synthetic/service",
        tag: "fixture",
        ...(options.environment ? { environment: options.environment } : {}),
      },
      volumes:
        options.backup === false
          ? []
          : [
              {
                name: `openmapx-${id}-data`,
                mountAt: "/data",
                backup: true,
                backupMode: options.backupMode ?? "tar",
              },
            ],
    }),
  );
}

function composeCalls(): string[][] {
  return vi
    .mocked(execa)
    .mock.calls.filter(([command]) => command === "docker")
    .map(([, args]) => {
      const list = (args ?? []) as string[];
      const composeIndex = list.indexOf("compose");
      if (composeIndex === -1) return list;
      let cursor = composeIndex + 1;
      while (cursor < list.length) {
        const token = list[cursor];
        if (
          token === "-f" ||
          token === "-p" ||
          token === "--project-directory" ||
          token === "--env-file"
        ) {
          cursor += 2;
        } else {
          break;
        }
      }
      return list.slice(cursor);
    });
}

function writeManifestFixture(name: string, body: Record<string, unknown>): string {
  const dir = join(root, "infra/docker/backups", name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = join(dir, "manifest.json");
  writeFileSync(filePath, JSON.stringify(body, null, 2), { mode: 0o600 });
  return filePath;
}

function withLabel(labels: Record<string, string>): string {
  return writeManifestFixture(
    `labelled-${Math.random().toString(16).slice(2)}`,
    formatOneManifest({
      name: "labelled",
      createdAt: "2026-12-01T04:23:00.000Z",
      labels,
      services: [],
    }),
  );
}

function withoutScope(): string {
  return writeManifestFixture(
    "without-scope",
    formatOneManifest({
      name: "without-scope",
      createdAt: "2026-12-01T04:23:00.000Z",
      scope: undefined,
      services: [],
    }),
  );
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-backup-lifecycle-"));
  writeRecoveryKitSources(join(root, "infra/docker"));
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
  service("postgis");
  vi.stubEnv("OPENMAPX_ROOT_DIR", root);
  vi.stubEnv("OPENMAPX_ENABLED_SERVICES", "postgis");
  vi.stubEnv("RETENTION_BACKUP_DAYS", "30");
  events = [];
  steps = [];
  failedStops = new Set();
  failedStarts = new Map();
  failedArchives = new Set();
  runningDatabases = ["postgis"];
  vi.mocked(execa).mockImplementation(((_command: string, args: string[]) => {
    if (args.includes("ps"))
      return Promise.resolve({
        exitCode: 0,
        stdout: JSON.stringify(
          [...runningDatabases, ...held()].map((Service) => ({
            Service,
            State: "running",
            Name: `openmapx-${Service}`,
          })),
        ),
        stderr: "",
      });
    if (args.includes("config"))
      return Promise.resolve({
        exitCode: 0,
        stdout: JSON.stringify({ name: "fixture" }),
        stderr: "",
      });
    // The Docker daemon answers, so a reported failure is a known outcome.
    if (args[0] === "info") return Promise.resolve({ exitCode: 0, stdout: "daemon", stderr: "" });
    const action = args.includes("start") ? "start" : args.includes("stop") ? "stop" : undefined;
    if (!action) throw Error(`Unexpected fixture operation ${args.join(" ")}`);
    const id = args.at(-1) ?? "";
    events.push(`${action}:${id}`);
    step(`${action}:${id}`);
    const failure = action === "stop" ? failedStops.delete(id) : (failedStarts.get(id) ?? 0) > 0;
    if (action === "start" && failure) failedStarts.set(id, (failedStarts.get(id) ?? 0) - 1);
    return Promise.resolve({
      exitCode: failure ? 1 : 0,
      stdout: "",
      stderr: failure ? "refused" : "",
    });
  }) as never);
  vi.mocked(pgDumpToFile).mockImplementation(async (_ctx, serviceId, _user, _db, output) => {
    step(`dump:${serviceId}`);
    writeFileSync(output, "synthetic SQL");
  });
  vi.mocked(tarVolumeToFile).mockImplementation(async (_volume, directory, name) => {
    const serviceId = name.split("__")[0] ?? "";
    events.push("archive");
    step(`archive:${serviceId}`);
    if (failedArchives.has(serviceId)) throw Error(`Archive of ${serviceId} failed`);
    return syntheticArchive(directory, name);
  });
  vi.stubEnv("OPENMAPX_LAUNCHER_IMAGE", HELPER);
});

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.mocked(execa).mockReset();
  vi.mocked(pgDumpToFile).mockReset();
  vi.mocked(tarVolumeToFile).mockReset();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("keeps the service's lease and publishes nothing when restarting it fails", async () => {
  failedStarts.set("postgis", 1);
  await expect(
    createBackup({ rootDir: root, name: "unrestarted", serviceIds: ["postgis"] }),
  ).rejects.toThrow("refused");
  expect(existsSync(join(root, "infra/docker/backups/unrestarted"))).toBe(false);
  expect(held()).toEqual(["postgis"]);
  expect(leaseOf("postgis")?.settlement?.outcome).toBe("unknown");
});

it.each(["exited", "created", "dead", "restarting", "paused"])(
  "checks %s state inside the lease before archiving",
  async (State) => {
    const normal = vi.mocked(execa).getMockImplementation();
    if (!normal) throw Error("Missing fixture");
    vi.mocked(execa).mockImplementation(((command: string, args: string[], options: unknown) => {
      if (args.includes("ps")) {
        step("ps");
        return Promise.resolve({
          exitCode: 0,
          stdout: JSON.stringify(
            args.includes("--all") ? [{ Service: "postgis", State, Name: "openmapx-postgis" }] : [],
          ),
          stderr: "",
        });
      }
      return Reflect.apply(normal, undefined, [command, args, options]);
    }) as never);
    await createBackup({ rootDir: root, name: "stopped", serviceIds: ["postgis"] });
    if (State === "paused" || State === "restarting") {
      expect(events).toEqual(["stop:postgis", "archive", "start:postgis"]);
      return;
    }
    expect(events).toEqual(["archive"]);
    expect(steps).toEqual(["ps[]", "ps[postgis]", "archive:postgis[postgis]"]);
  },
);

it("restarts a service even when the stop acknowledgement fails", async () => {
  failedStops.add("postgis");
  await expect(
    createBackup({ rootDir: root, name: "stop", serviceIds: ["postgis"] }),
  ).rejects.toThrow("refused");
  expect(events).toEqual(["stop:postgis", "start:postgis"]);
  expect(held()).toEqual([]);
});

it("dumps first, then stops, archives and starts each tar service before the next", async () => {
  dumpAndTwoTarServices();
  await createBackup({ rootDir: root, name: "b1" });
  expect(steps).toEqual([
    "dump:postgis[]",
    "stop:dawarich[dawarich]",
    "archive:dawarich[dawarich]",
    "start:dawarich[dawarich]",
    "stop:traefik[traefik]",
    "archive:traefik[traefik]",
    "start:traefik[traefik]",
  ]);
  expect(held()).toEqual([]);
});

it.each([true, false])(
  "recovers an interrupted archive before the next backup or timer check (running=%s)",
  async (initial) => {
    dumpAndTwoTarServices();
    const normal = vi.mocked(execa).getMockImplementation();
    if (!normal) throw Error("Missing Docker fixture");
    const running = new Set(initial ? ["dawarich"] : []);
    vi.mocked(execa).mockImplementation(((cmd: string, args: string[], options: unknown) => {
      if (args.includes("ps"))
        return Promise.resolve({
          exitCode: 0,
          stdout: JSON.stringify([...running].map((Service) => ({ Service, State: "running" }))),
          stderr: "",
        });
      if (args.includes("stop")) running.delete(args.at(-1) ?? "");
      if (args.includes("start")) running.add(args.at(-1) ?? "");
      return Reflect.apply(normal, undefined, [cmd, args, options]);
    }) as never);

    const state = join(infraDir(), "state");
    const snapshot = join(root, "crash");
    vi.mocked(tarVolumeToFile).mockImplementationOnce(async () => {
      expect(running.size).toBe(0);
      expect(events).toEqual(initial ? ["stop:dawarich"] : []);
      cpSync(state, snapshot, { recursive: true });
      throw Error("interrupted");
    });
    const locked = <T>(run: () => Promise<T>) => coreServices.withBackupStoreLock(infraDir(), run);
    mkdirSync(join(infraDir(), "backups"), { recursive: true });
    await expect(
      locked(() => createBackup({ name: "lost", serviceIds: ["dawarich", "traefik"] })),
    ).rejects.toThrow("interrupted");

    // Replay the disk and Docker state at SIGKILL, before the in-process restart.
    for (const manual of [true, false]) {
      cpSync(snapshot, state, { recursive: true });
      running.clear();
      steps.length = 0;
      expect(hostLeases(infraDir())).toBe("busy");
      if (manual) {
        await locked(() => createBackup({ name: "next", serviceIds: ["traefik"] }));
      } else {
        // The timer can recover even when the stopped database defers the daily slot.
        await runDueBackup(root, {
          create: createBackup,
          discover: discoverBackupableServices,
          remove: vi.fn(),
          prune: vi.fn(),
          restoreTest: async () => null,
        });
      }
      expect(steps).toEqual([
        ...(initial ? ["start:dawarich[dawarich]"] : []),
        ...(manual ? ["archive:traefik[traefik]"] : []),
      ]);
      expect([...running]).toEqual(initial ? ["dawarich"] : []);
      expect(held()).toEqual([]);
    }
  },
);

it("restarts the failed service while still holding its lease and stops no other", async () => {
  dumpAndTwoTarServices();
  failedArchives.add("traefik");
  await expect(createBackup({ rootDir: root, name: "b2" })).rejects.toThrow(
    "Archive of traefik failed",
  );
  expect(events.filter((event) => event.startsWith("stop"))).toEqual([
    "stop:dawarich",
    "stop:traefik",
  ]);
  expect(steps.at(-1)).toBe("start:traefik[traefik]");
  expect(held()).toEqual([]);
  expect(existsSync(join(root, "infra/docker/backups/b2"))).toBe(false);
});

it("keeps the lease when the restart after a failed archive fails", async () => {
  dumpAndTwoTarServices();
  failedArchives.add("traefik");
  failedStarts.set("traefik", 1);
  await expect(createBackup({ rootDir: root, name: "b3" })).rejects.toThrow();
  expect(held()).toEqual(["traefik"]);
  expect(leaseOf("traefik")?.settlement?.outcome).toBe("unknown");
  expect(existsSync(join(root, "infra/docker/backups/b3"))).toBe(false);
});

it("refuses before dumping anything and names a database that is not running", async () => {
  dumpAndTwoTarServices();
  service("dawarich-postgis", {
    backupMode: "pg_dump",
    environment: { POSTGRES_USER: "postgres", POSTGRES_DB: "dawarich" },
  });
  vi.stubEnv("OPENMAPX_ENABLED_SERVICES", "postgis,dawarich-postgis,dawarich");
  const refusal = createBackup({ rootDir: root, name: "b4" });
  await expect(refusal).rejects.toBeInstanceOf(BackupPreflightError);
  await expect(refusal).rejects.toThrow("openmapx services start dawarich-postgis");
  expect(steps).toEqual([]);
  expect(existsSync(join(root, "infra/docker/backups/b4"))).toBe(false);

  runningDatabases.push("dawarich-postgis");
  await createBackup({ rootDir: root, name: "b4" });
  expect(steps.slice(0, 2)).toEqual(["dump:dawarich-postgis[]", "dump:postgis[]"]);
});

it("stops nothing and removes the directory when a dump fails", async () => {
  dumpAndTwoTarServices();
  vi.mocked(pgDumpToFile).mockRejectedValue(Error("Dump refused"));
  await expect(createBackup({ rootDir: root, name: "b4" })).rejects.toThrow("Dump refused");
  expect(events.some((event) => event.startsWith("stop"))).toBe(false);
  expect(existsSync(join(root, "infra/docker/backups/b4"))).toBe(false);
});

it("fails after the wait with earlier services running and the directory removed, naming the holder", async () => {
  dumpAndTwoTarServices();
  await holdTargets(["traefik"], "service.restart");
  await expect(
    createBackup({ rootDir: root, name: "b5", leaseWaitMs: 50, leasePollMs: 10 }),
  ).rejects.toThrow(/service\.restart/);
  expect(steps).toEqual([
    "dump:postgis[traefik]",
    "stop:dawarich[dawarich,traefik]",
    "archive:dawarich[dawarich,traefik]",
    "start:dawarich[dawarich,traefik]",
  ]);
  expect(held()).toEqual(["traefik"]);
  expect(existsSync(join(root, "infra/docker/backups/b5"))).toBe(false);
});

it("never stops a service outside a services scope", async () => {
  dumpAndTwoTarServices();
  await createBackup({ rootDir: root, name: "b6", serviceIds: ["postgis"] });
  expect(events.some((event) => event.startsWith("stop"))).toBe(false);
  expect(held()).toEqual([]);
});

it("refuses a restore that holds the services while a create waits for one, and the create goes on", async () => {
  dumpAndTwoTarServices();
  mkdirSync(join(infraDir(), "backups"), { recursive: true });
  const releaseRestore = await holdTargets(["dawarich", "postgis", "traefik"], "backup.restore");
  // The agent runs a create under the backup-store lock.
  const create = coreServices.withBackupStoreLock(infraDir(), () =>
    createBackup({ rootDir: root, name: "b7", leaseWaitMs: 10_000, leasePollMs: 10 }),
  );
  await vi.waitFor(() => expect(steps).toContain("dump:postgis[dawarich,postgis,traefik]"));
  // The restore holds every lease and then waits for the store lock, here briefly.
  const refusal = await coreServices
    .withRecoverableLock(
      coreServices.backupStoreLockPath(infraDir()),
      { purpose: "backup-store", waitMs: 50 },
      async () => "restored",
    )
    .catch((error: unknown) => error);
  expect(refusal).toBeInstanceOf(coreServices.LockBusyError);
  expect(String((refusal as Error).message)).toContain("backup-store");
  await releaseRestore();
  await expect(create).resolves.toMatchObject({ name: "b7" });
  expect(steps.at(-1)).toBe("start:traefik[traefik]");
  expect(held()).toEqual([]);
});

it("restarts the stopped service after an ordinary failure even when its start takes over two seconds", async () => {
  service("tileserver");
  vi.stubEnv("OPENMAPX_ENABLED_SERVICES", "postgis,tileserver");
  // Fail on the second archive, the one of the second service.
  vi.mocked(tarVolumeToFile).mockReset();
  vi.mocked(tarVolumeToFile)
    .mockImplementationOnce(async (_volume, directory, name) => syntheticArchive(directory, name))
    .mockRejectedValueOnce(Error("Archive disk full"));
  const normal = vi.mocked(execa).getMockImplementation();
  if (!normal) throw Error("Missing Docker fixture");
  vi.mocked(execa).mockImplementation((async (command: string, args: string[]) => {
    if (args.includes("start") && args.at(-1) === "tileserver")
      await new Promise((resolve) => setTimeout(resolve, 2100));
    return Reflect.apply(normal, undefined, [command, args]);
  }) as never);

  await expect(
    createBackup({ rootDir: root, name: "ordinary", serviceIds: ["postgis", "tileserver"] }),
  ).rejects.toThrow("Archive disk full");
  expect(events).toEqual(["stop:postgis", "start:postgis", "stop:tileserver", "start:tileserver"]);
  expect(held()).toEqual([]);
  expect(existsSync(join(root, "infra/docker/backups/ordinary"))).toBe(false);
});

it("preserves incomplete files while an archive writer remains unresolved", async () => {
  vi.mocked(tarVolumeToFile).mockImplementation(async (_volume, directory, name) => {
    writeFileSync(join(directory, name), "partial");
    throw new BackupWriterUnresolvedError("Unresolved fixture writer");
  });
  await expect(
    createBackup({ rootDir: root, name: "unresolved", serviceIds: ["postgis"] }),
  ).rejects.toThrow("Unresolved");
  const directory = join(root, "infra/docker/backups/unresolved");
  expect(existsSync(join(directory, "postgis__openmapx-postgis-data.tar.gz"))).toBe(true);
  expect(existsSync(join(directory, "manifest.json"))).toBe(false);
});

it("discards the instance backup when the extension state cannot be synced", async () => {
  dumpAndTwoTarServices();
  const directory = join(infraDir(), "backups", "state-failure");
  const realFsync = filesystem.fsyncSync;
  vi.spyOn(filesystem, "fsyncSync").mockImplementation((fd) => {
    if (existsSync(join(directory, coreServices.EXTENSION_STATE_FILE))) {
      throw Error("Extension state sync failed");
    }
    realFsync(fd);
  });
  syncBuiltinESMExports();
  await expect(createBackup({ rootDir: root, name: "state-failure" })).rejects.toThrow(
    "Extension state sync failed",
  );
  expect(existsSync(directory)).toBe(false);
  expect(held()).toEqual([]);
});

it.each(["services", "instance"])("keeps the %s manifest on fsync failure", async (scope) => {
  if (scope === "instance") dumpAndTwoTarServices();
  const manifest = join(root, "infra/docker/backups/ambiguous/manifest.json");
  const realFsync = filesystem.fsyncSync;
  let injected = false;
  vi.spyOn(filesystem, "fsyncSync").mockImplementation((fd) => {
    if (!injected && existsSync(manifest)) {
      injected = true;
      throw Error("Post-rename fsync failed");
    }
    realFsync(fd);
  });
  syncBuiltinESMExports();
  await expect(
    createBackup({
      rootDir: root,
      name: "ambiguous",
      ...(scope === "services" ? { serviceIds: ["postgis"] } : {}),
    }),
  ).rejects.toThrow("Post-rename");
  expect(existsSync(join(root, "infra/docker/backups/ambiguous/extension-state.tar.gz"))).toBe(
    scope === "instance",
  );
  expect(injected).toBe(true);
  expect(existsSync(manifest)).toBe(true);
});

it("checks cancellation after the archive's hash before publishing", async () => {
  const registration = vi.spyOn(process, "on");
  const forcedExit = vi.spyOn(process, "exit").mockImplementation(() => {
    throw Error("Unexpected forced exit");
  });
  const signalTasks: Promise<unknown>[] = [];
  let interrupted = false;
  // The writer hashes the archive it wrote; the interruption arrives as it returns.
  vi.mocked(tarVolumeToFile).mockImplementation(async (_volume, directory, name) => {
    const archive = syntheticArchive(directory, name);
    interrupted = true;
    const listener = registration.mock.calls.find(([event]) => event === "SIGTERM")?.[1];
    if (typeof listener !== "function") throw Error("Backup signal handler missing");
    // Invoke this backup's registered handler; never signal the test worker.
    signalTasks.push(Promise.resolve(Reflect.apply(listener, process, [])).catch((error) => error));
    return archive;
  });
  try {
    await expect(
      createBackup({ rootDir: root, name: "hash", serviceIds: ["postgis"] }),
    ).rejects.toThrow("Backup interrupted");
    expect(interrupted).toBe(true);
    expect(existsSync(join(root, "infra/docker/backups/hash"))).toBe(false);
    expect(events.filter((event) => event === "start:postgis")).toHaveLength(1);
    expect(forcedExit).not.toHaveBeenCalled();
  } finally {
    await Promise.all(signalTasks);
  }
});

it.each([false, true])(
  "restarts the service and publishes nothing when cancellation arrives during its restart (uncertain=%s)",
  async (uncertain) => {
    const registration = vi.spyOn(process, "on");
    const forcedExit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw Error("Unexpected forced exit");
    });
    const normal = vi.mocked(execa).getMockImplementation();
    if (!normal) throw Error("Missing Docker fixture");
    let interrupted = false;
    vi.mocked(execa).mockImplementation(((command: string, args: string[]) => {
      const result = Reflect.apply(normal, undefined, [command, args]);
      if (!interrupted && args.includes("start")) {
        interrupted = true;
        const listener = registration.mock.calls.find(([event]) => event === "SIGTERM")?.[1];
        if (typeof listener !== "function") throw Error("Backup signal handler missing");
        Reflect.apply(listener, process, []);
      }
      return uncertain && args.includes("start")
        ? Promise.resolve(result).then((value) => ({ ...value, failed: true }))
        : result;
    }) as never);
    await expect(
      createBackup({ rootDir: root, name: "late", serviceIds: ["postgis"] }),
    ).rejects.toThrow("Backup interrupted");
    expect(existsSync(join(root, "infra/docker/backups/late"))).toBe(false);
    expect(events.filter((event) => event === "start:postgis")).toHaveLength(uncertain ? 2 : 1);
    // A start that never reported success leaves the service's state unknown.
    expect(held()).toEqual(uncertain ? ["postgis"] : []);
    expect(forcedExit).not.toHaveBeenCalled();
  },
);

it("writes scope services and the labels, and dumps only the named service", async () => {
  service("postgis", {
    backupMode: "pg_dump",
    environment: { POSTGRES_USER: "postgres", POSTGRES_DB: "openmapx" },
  });
  service("tileserver");
  vi.stubEnv("OPENMAPX_ENABLED_SERVICES", "postgis,tileserver");
  const normal = vi.mocked(execa).getMockImplementation();
  if (!normal) throw Error("Missing Docker fixture");
  vi.mocked(execa).mockImplementation(((command: string, args: string[], options: unknown) => {
    if (command === "docker" && args.some((arg) => arg.includes("drizzle.__drizzle_migrations"))) {
      return Promise.resolve({ exitCode: 0, stdout: "2000|f|f|\n", stderr: "" });
    }
    return Reflect.apply(normal, undefined, [command, args, options]);
  }) as never);

  const result = await createBackup({
    rootDir: root,
    name: "pre-update-job1",
    serviceIds: ["postgis"],
    labels: { "openmapx.purpose": "pre-update", "openmapx.job": "job1" },
  });
  expect(result.manifest.scope).toBe("services");
  expect(result.manifest.labels).toEqual({
    "openmapx.purpose": "pre-update",
    "openmapx.job": "job1",
  });
  expect(result.manifest.services.map((s) => s.id)).toEqual(["postgis"]);
  expect(result.manifest.components).toEqual([
    expect.objectContaining({
      kind: "database",
      service: "postgis",
      volume: "openmapx-postgis-data",
      file: "postgis__openmapx-postgis-data.dump",
    }),
  ]);
  expect(composeCalls().filter((args) => args[0] === "stop")).toEqual([]);
});

it("rejects a non-platform postgis database before dumping or stopping services", async () => {
  dumpAndTwoTarServices();
  service("postgis", {
    backupMode: "pg_dump",
    environment: { POSTGRES_USER: "postgres", POSTGRES_DB: "another" },
  });
  await expect(createBackup({ rootDir: root, name: "wrong-db" })).rejects.toThrow(
    "exactly one postgis platform database dump",
  );
  expect(steps).toEqual([]);
});

it("writes a manifest every reader parses back unchanged, with a volume component for a tar volume", async () => {
  dumpAndTwoTarServices();
  const result = await createBackup({ rootDir: root, name: "round-trip" });
  expect(result.manifest.components).toEqual([
    expect.objectContaining({ kind: "database", service: "postgis" }),
    expect.objectContaining({
      kind: "volume",
      service: "dawarich",
      volume: "openmapx-dawarich-data",
      resolvedName: "fixture_openmapx-dawarich-data",
      file: "dawarich__openmapx-dawarich-data.tar.gz",
    }),
    expect.objectContaining({ kind: "volume", service: "traefik" }),
    expect.objectContaining({
      kind: "extension-state",
      file: "extension-state.tar.gz",
      extensions: [],
    }),
    expect.objectContaining({ kind: "recovery-kit", file: "recovery-kit.tar" }),
  ]);
  expect(result.manifest.release).toBeNull();
  expect(readBackupManifest(join(root, "infra/docker/backups/round-trip/manifest.json"))).toEqual(
    result.manifest,
  );
});

it("reads the committed format 1 manifest, which every later release must read", () => {
  const dir = copyFormatOneFixture(join(root, "infra/docker/backups"), "fixture");
  const manifest = readBackupManifest(join(dir, "manifest.json"));
  expect(manifest.scope).toBe("instance");
  expect(manifest.labels["openmapx.targetRelease"]).toBe("v1.1.0");
});

it("refuses a plain-SQL database dump, and no restore path loads one", () => {
  const dir = join(root, "infra/docker/backups/plain");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify(
      formatOneManifest({
        name: "plain",
        createdAt: "2026-04-19T00:00:00.000Z",
        services: [{ id: "postgis" }],
        components: [
          {
            kind: "database",
            service: "postgis",
            volume: "openmapx-pgdata",
            file: "postgis__openmapx-pgdata.sql.gz",
            sizeBytes: 0,
          },
        ],
      }),
    ),
  );
  expect(() => readBackupManifest(join(dir, "manifest.json"))).toThrow(
    "A database file must end in .dump",
  );
  const cliRoot = join(fileURLToPath(import.meta.url), "../..");
  for (const file of ["src/lib/backup-restore.ts", "src/commands/backup.ts"]) {
    const source = readFileSync(join(cliRoot, file), "utf8");
    expect(source).not.toContain("gunzip");
    expect(source).not.toContain("loadPlainDump");
    expect(source).not.toContain(".sql.gz");
  }
});

it("refuses a manifest of format 2 with the newer release hint", () => {
  const dir = copyFormatOneFixture(join(root, "infra/docker/backups"), "newer");
  const path = join(dir, "manifest.json");
  writeFileSync(
    path,
    JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), formatVersion: 2 }),
  );
  expect(() => readBackupManifest(path)).toThrow(
    "This backup was written by a newer release (format 2); restore it with that release",
  );
});

it("puts one recovery kit, last, in an instance backup and records its digest and journal", async () => {
  dumpAndTwoTarServices();
  await appendErasureRequest(
    join(infraDir(), "state/api/erasure/journal.jsonl"),
    Buffer.from(RECOVERY_KIT_TEST_KEYS.erasureJournalKey, "base64url"),
    "erased-user",
  );
  const result = await createBackup({ rootDir: root, name: "with-kit" });
  const kits = result.manifest.components.filter((component) => component.kind === "recovery-kit");
  expect(kits).toHaveLength(1);
  const kit = kits[0] as coreServices.BackupRecoveryKitComponent;
  const file = join(root, "infra/docker/backups/with-kit/recovery-kit.tar");
  expect(kit.sha256).toBe(createHash("sha256").update(readFileSync(file)).digest("hex"));
  expect(kit.sizeBytes).toBe(readFileSync(file).length);
  expect(kit.journal).toEqual({ coverageStartedAt: "2000-01-01T00:00:00.000Z", requests: 1 });
  expect(result.manifest.componentOrder.at(-1)).toBe("recovery-kit.tar");
  expect(steps.at(-1)).toBe("start:traefik[traefik]");
  const read = await coreServices.readRecoveryKit(file);
  expect(read.instanceId).toBe(coreServices.readInstanceId(infraDir()));
  expect(result.manifest.instanceId).toBe(read.instanceId);
  expect(readBackupManifest(join(root, "infra/docker/backups/with-kit/manifest.json"))).toEqual(
    result.manifest,
  );
});

it("refuses publication if the secrets key changes during the dump", async () => {
  dumpAndTwoTarServices();
  vi.mocked(pgDumpToFile).mockImplementationOnce(async (_ctx, _id, _user, _db, output) => {
    writeFileSync(output, "synthetic SQL");
    writeRecoveryKitSources(infraDir(), { secretsKey: Buffer.alloc(32, 99).toString("base64url") });
  });
  await expect(createBackup({ rootDir: root, name: "changed-key" })).rejects.toThrow(
    /key fingerprints/,
  );
  expect(existsSync(join(backupsRoot(), "changed-key"))).toBe(false);
});

it("puts no recovery kit in a services backup", async () => {
  dumpAndTwoTarServices();
  const result = await createBackup({ rootDir: root, name: "no-kit", serviceIds: ["postgis"] });
  expect(result.manifest.instanceId).toBe(coreServices.readInstanceId(infraDir()));
  expect(result.manifest.components.some((component) => component.kind === "recovery-kit")).toBe(
    false,
  );
  expect(existsSync(join(root, "infra/docker/backups/no-kit/recovery-kit.tar"))).toBe(false);
});

it("refuses an instance backup without .env before stopping anything", async () => {
  dumpAndTwoTarServices();
  rmSync(join(infraDir(), ".env"));
  await expect(createBackup({ rootDir: root, name: "kit-fails" })).rejects.toThrow(
    "The deployment environment infra/docker/.env cannot be read",
  );
  expect(existsSync(join(root, "infra/docker/backups/kit-fails"))).toBe(false);
  expect(events.some((event) => event.startsWith("stop"))).toBe(false);
  expect(held()).toEqual([]);
});

it("refuses an instance backup with an unreadable optional kit file before stopping anything", async () => {
  dumpAndTwoTarServices();
  mkdirSync(join(infraDir(), "secrets/transitous-feed-proxy.age"));
  await expect(createBackup({ rootDir: root, name: "kit-fails" })).rejects.toThrow(
    "The file secrets/transitous-feed-proxy.age must be a regular file",
  );
  expect(existsSync(join(root, "infra/docker/backups/kit-fails"))).toBe(false);
  expect(events.some((event) => event.startsWith("stop"))).toBe(false);
});

it("removes the directory when the kit's journal cannot be read, after starting every service", async () => {
  dumpAndTwoTarServices();
  writeFileSync(join(infraDir(), "state/api/erasure/journal.jsonl"), "not a journal\n", {
    mode: 0o600,
  });
  await expect(createBackup({ rootDir: root, name: "kit-fails" })).rejects.toThrow(
    "Invalid erasure journal",
  );
  expect(existsSync(join(root, "infra/docker/backups/kit-fails"))).toBe(false);
  expect(events.some((event) => event.startsWith("stop"))).toBe(true);
  expect(steps.at(-1)).toBe("start:traefik[traefik]");
  expect(held()).toEqual([]);
});

/** An integration the operations agent installed and recorded. */
function writeAgentIntegration(integrationId: string, extensionId: string) {
  const paths = coreServices.hostStatePaths(infraDir());
  mkdirSync(paths.directory, { recursive: true, mode: 0o700 });
  const store = join(paths.customIntegrations, integrationId);
  mkdirSync(store, { recursive: true, mode: 0o700 });
  const contents = `{"id":"${integrationId}"}\n`;
  writeFileSync(join(store, "manifest.json"), contents);
  const records = coreServices.integrationRecordsDirectory(infraDir());
  mkdirSync(records, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(records, `${integrationId}.json`),
    JSON.stringify({
      version: 1,
      integrationId,
      extensionId,
      status: "ok",
      reason: null,
      source: { kind: "upload", sha256: "b".repeat(64) },
      files: [
        { path: "manifest.json", sha256: createHash("sha256").update(contents).digest("hex") },
      ],
      pending: null,
    }),
    { mode: 0o600 },
  );
}

it("puts the extension state, listing installed_extension, after the archives and before the kit", async () => {
  dumpAndTwoTarServices({
    fenceHeld: false,
    replayPending: false,
    installedExtensions: [
      { id: "demo-ext", version: "1.2.0" },
      { id: "overlay-ext", version: "0.3.0-beta.1+build" },
    ],
  });
  writeAgentIntegration("overlay", "overlay-ext");
  const result = await createBackup({ rootDir: root, name: "with-extensions" });
  const states = result.manifest.components.filter(
    (component) => component.kind === "extension-state",
  );
  expect(states).toHaveLength(1);
  const state = states[0] as coreServices.BackupExtensionStateComponent;
  expect(state.extensions).toEqual([
    { id: "demo-ext", version: "1.2.0" },
    { id: "overlay-ext", version: "0.3.0-beta.1+build" },
  ]);
  const file = join(root, "infra/docker/backups/with-extensions/extension-state.tar.gz");
  expect(state.file).toBe("extension-state.tar.gz");
  expect(state.sha256).toBe(createHash("sha256").update(readFileSync(file)).digest("hex"));
  expect(state.sizeBytes).toBe(readFileSync(file).length);
  expect(result.manifest.componentOrder.slice(-2)).toEqual([
    "extension-state.tar.gz",
    "recovery-kit.tar",
  ]);
  expect(result.manifest.componentOrder.indexOf("extension-state.tar.gz")).toBeGreaterThan(
    result.manifest.componentOrder.indexOf("traefik__openmapx-traefik-data.tar.gz"),
  );
  expect(
    readBackupManifest(join(root, "infra/docker/backups/with-extensions/manifest.json")),
  ).toEqual(result.manifest);
  const fresh = join(root, "fresh/infra/docker");
  mkdirSync(fresh, { recursive: true });
  await expect(coreServices.restoreExtensionState(fresh, file)).resolves.toEqual({
    extensions: state.extensions,
  });
  expect(
    readFileSync(
      join(coreServices.hostStatePaths(fresh).customIntegrations, "overlay", "manifest.json"),
      "utf8",
    ),
  ).toBe('{"id":"overlay"}\n');
});

it("puts no extension state in a services backup", async () => {
  dumpAndTwoTarServices({
    fenceHeld: false,
    replayPending: false,
    installedExtensions: [{ id: "demo-ext", version: "1.2.0" }],
  });
  const result = await createBackup({ rootDir: root, name: "no-ext", serviceIds: ["postgis"] });
  expect(result.manifest.components.some((component) => component.kind === "extension-state")).toBe(
    false,
  );
  expect(existsSync(join(root, "infra/docker/backups/no-ext/extension-state.tar.gz"))).toBe(false);
});

it.each([
  ["longer than 256 characters", "1".repeat(257)],
  ["empty", ""],
  ["beyond ASCII", "1.0.0-ä"],
])("refuses an installed version %s before stopping anything", async (_label, version) => {
  dumpAndTwoTarServices({
    fenceHeld: false,
    replayPending: false,
    installedExtensions: [{ id: "demo-ext", version }],
  });
  await expect(createBackup({ rootDir: root, name: "bad-version" })).rejects.toThrow(
    "Extension demo-ext has a version this backup format cannot record",
  );
  expect(existsSync(join(root, "infra/docker/backups/bad-version"))).toBe(false);
  expect(events.some((event) => event.startsWith("stop"))).toBe(false);
  expect(steps.some((entry) => entry.startsWith("dump"))).toBe(false);
});

it("refuses an instance backup whose extension state holds a link before stopping anything", async () => {
  dumpAndTwoTarServices();
  writeAgentIntegration("overlay", "overlay-ext");
  filesystem.symlinkSync(
    "/etc/passwd",
    join(coreServices.hostStatePaths(infraDir()).customIntegrations, "overlay", "link"),
  );
  await expect(createBackup({ rootDir: root, name: "linked" })).rejects.toThrow(
    "The extension state holds custom-integrations/overlay/link, which is not a regular file or directory",
  );
  expect(existsSync(join(root, "infra/docker/backups/linked"))).toBe(false);
  expect(events.some((event) => event.startsWith("stop"))).toBe(false);
});

it.each([
  [
    "a symbolic link",
    (key: string) => {
      rmSync(key);
      writeFileSync(join(root, "elsewhere"), RECOVERY_KIT_TEST_KEYS.secretsKey);
      filesystem.symlinkSync(join(root, "elsewhere"), key);
    },
    "The key file secrets/secrets-key must be a regular file",
  ],
  [
    "a second link",
    (key: string) => {
      rmSync(key);
      writeFileSync(key, RECOVERY_KIT_TEST_KEYS.secretsKey);
      filesystem.linkSync(key, join(root, "second-link"));
    },
    "The key file secrets/secrets-key must have exactly one link",
  ],
  [
    "an oversized file",
    (key: string) => {
      rmSync(key);
      writeFileSync(key, "A".repeat(4097));
    },
    "The key file secrets/secrets-key exceeds the size limit",
  ],
])("refuses a key file that is %s before stopping anything", async (_name, replace, message) => {
  replace(join(infraDir(), "secrets/secrets-key"));
  await expect(createBackup({ rootDir: root, name: "unsafe-key" })).rejects.toThrow(message);
  expect(events.some((event) => event.startsWith("stop"))).toBe(false);
});

it("writes scope instance and empty labels without options", async () => {
  dumpAndTwoTarServices();
  const result = await createBackup({ rootDir: root, name: "2026-12-01T04-23-00Z" });
  expect(result.manifest.scope).toBe("instance");
  expect(result.manifest.labels).toEqual({});
});

it("refuses a scope service without a backup volume before anything is written", async () => {
  service("web", { backup: false });
  vi.stubEnv("OPENMAPX_ENABLED_SERVICES", "postgis,web");
  await expect(createBackup({ rootDir: root, name: "x", serviceIds: ["web"] })).rejects.toThrow(
    "Service web has no backup volume",
  );
  expect(existsSync(join(root, "infra/docker/backups/x"))).toBe(false);
});

it("reads a manifest labelled openmapx.targetRelease", () => {
  expect(
    readBackupManifest(withLabel({ "openmapx.targetRelease": "v1.4.0" })).labels[
      "openmapx.targetRelease"
    ],
  ).toBe("v1.4.0");
});

it("leaves Redis out of the backupable built-in services", async () => {
  const repository = fileURLToPath(new URL("../../..", import.meta.url));
  vi.stubEnv("OPENMAPX_ROOT_DIR", repository);
  vi.stubEnv("OPENMAPX_ENABLED_SERVICES", "postgis,redis");
  const targets = await discoverBackupableServices({ rootDir: repository });
  const ids = targets.map((target) => target.id);
  expect(ids).toContain("postgis");
  expect(ids).not.toContain("redis");
});

it("refuses a manifest without scope and one with a malformed label", () => {
  expect(() => readBackupManifest(withoutScope())).toThrow("Malformed backup scope");
  expect(() => readBackupManifest(withLabel({ purpose: "x" }))).toThrow("Malformed backup labels");
});

const backupsRoot = () => join(root, "infra/docker/backups");

/** The backups filesystem as `measureStorage` reports it. */
const measureReturns =
  (status: { filesystems: Array<Record<string, unknown>> }): typeof measureStorage =>
  async () => ({
    measuredAt: new Date().toISOString(),
    filesystems: status.filesystems.map((entry) => ({
      totalInodes: null,
      freeInodes: null,
      level: "ok" as const,
      ...entry,
    })) as Awaited<ReturnType<typeof measureStorage>>["filesystems"],
  });

it("refuses before writing anything while an update's maintenance holds the fence", async () => {
  databaseState({ fenceHeld: true, replayPending: false });
  await expect(createBackup({ rootDir: root, name: "b" })).rejects.toThrow(
    "A configuration maintenance holds the data-manager fence; take the backup after it settles",
  );
  expect(existsSync(join(backupsRoot(), "b"))).toBe(false);
  expect(pgDumpToFile).not.toHaveBeenCalled();
  expect(events).toEqual(["database-state"]);
});

it("refuses while a restored database waits for its replay", async () => {
  databaseState({ fenceHeld: false, replayPending: true });
  await expect(createBackup({ rootDir: root, name: "b" })).rejects.toThrow(
    "A restored database is waiting for its erasures to be replayed; run openmapx backup replay-erasures first",
  );
  expect(existsSync(join(backupsRoot(), "b"))).toBe(false);
  expect(pgDumpToFile).not.toHaveBeenCalled();
});

it("reads the database's state in the one read-only query it already makes before dumping", async () => {
  dumpAndTwoTarServices();
  await createBackup({ rootDir: root, name: "b" });
  const reads = composeCalls().filter((args) => args.includes("psql"));
  expect(reads).toEqual([
    [
      ...databaseClientExec("postgis"),
      "psql",
      "-U",
      "postgres",
      "-d",
      "openmapx",
      "-v",
      "ON_ERROR_STOP=1",
      "-At",
      "-F",
      "|",
      "-c",
      coreServices.BACKUP_DATABASE_STATE_SQL,
    ],
  ]);
  expect(steps[0]).toBe("dump:postgis[]");
});

describe("the pre-update backup of a host update", () => {
  const UPDATE = "5b1e2c3d-4f5a-4b6c-8d7e-9f0a1b2c3d4e";
  const OTHER = "6c2f3d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
  const NAME = `pre-update-${UPDATE}`;
  const LABELS = {
    "openmapx.purpose": "pre-update",
    "openmapx.job": UPDATE,
    "openmapx.targetRelease": "v1.0.2",
  };
  type Fence = Record<"maintenanceId" | "candidateId" | "fenceId" | "operationKey", string> &
    Record<"executor" | "principal", string | null>;
  let reads: string[];

  /** The fence the update prepared under the host lease the read runs in. */
  function ownFence(): Fence {
    const held = currentHostLease();
    if (!held) throw Error("The database state was read outside a host lease");
    return {
      maintenanceId: UPDATE,
      candidateId: UPDATE,
      fenceId: held.owner.executionId,
      operationKey: held.owner.operationKey,
      executor: "host-cli",
      principal: "host-cli",
    };
  }

  /**
   * The platform database, dumped, with `fences` prepared: the host update's
   * read lists them as hex of a JSON array, and nothing when there are none.
   */
  function preparedFences(
    fences: () => Fence[],
    state: { fenceHeld?: boolean; replayPending?: boolean; listing?: string } = {},
  ) {
    service("postgis", {
      backupMode: "pg_dump",
      environment: { POSTGRES_USER: "postgres", POSTGRES_DB: "openmapx" },
    });
    const normal = vi.mocked(execa).getMockImplementation();
    if (!normal) throw Error("Missing Docker fixture");
    const flag = (value: boolean) => (value ? "t" : "f");
    vi.mocked(execa).mockImplementation(((command: string, args: string[], options: unknown) => {
      if (
        command === "docker" &&
        args.some((arg) => arg.includes("drizzle.__drizzle_migrations"))
      ) {
        const sql = args.at(-1) ?? "";
        reads.push(sql);
        const listed = fences();
        const head = `2000|${flag(state.fenceHeld ?? listed.length > 0)}|${flag(state.replayPending ?? false)}|`;
        const listing =
          state.listing ??
          (listed.length === 0 ? "" : Buffer.from(JSON.stringify(listed)).toString("hex"));
        return Promise.resolve({
          exitCode: 0,
          stdout:
            sql === coreServices.HOST_UPDATE_BACKUP_DATABASE_STATE_SQL
              ? `${head}|${listing}\n`
              : `${head}\n`,
          stderr: "",
        });
      }
      return Reflect.apply(normal, undefined, [command, args, options]);
    }) as never);
  }

  /** `createBackup` as the host apply calls it, under its host lease on every service. */
  const underHostLease = (options: Partial<Parameters<typeof createBackup>[0]> = {}) =>
    withHostTargets({ kind: "release.apply", targets: ["postgis"] }, () =>
      createBackup({
        rootDir: root,
        name: NAME,
        serviceIds: ["postgis"],
        labels: LABELS,
        hostUpdateId: UPDATE,
        ...options,
      }),
    );

  async function refusedBeforeAnything(refusal: Promise<unknown>, message: string | RegExp) {
    await expect(refusal).rejects.toBeInstanceOf(BackupPreflightError);
    await expect(refusal).rejects.toThrow(message);
    expect(pgDumpToFile).not.toHaveBeenCalled();
    expect(existsSync(join(backupsRoot(), NAME))).toBe(false);
    expect(held()).toEqual([]);
  }

  beforeEach(() => {
    reads = [];
  });

  it("keeps an earlier failed check when writing the pre-update backup", async () => {
    preparedFences(() => [ownFence()]);
    mkdirSync(join(backupsRoot(), "prior"), { recursive: true });
    const failed = { ok: false, at: "2026-03-16T04:23:00.000Z" };
    await coreServices.updateBackupChecks(infraDir(), (record) => {
      record.backups.prior = { components: ["a".repeat(64)], integrity: failed, restoreTest: null };
    });
    const { manifest } = await underHostLease();
    const record = coreServices.readBackupChecks(infraDir());
    expect(coreServices.checksFor(record, manifest)?.integrity?.ok).toBe(true);
    expect(record.backups.prior?.integrity).toEqual(failed);
  });

  it("is taken under the update's own prepared fence, read with the fence's identity", async () => {
    preparedFences(() => [ownFence()]);
    const { manifest } = await underHostLease();
    expect(reads).toEqual([coreServices.HOST_UPDATE_BACKUP_DATABASE_STATE_SQL]);
    expect(
      coreServices.HOST_UPDATE_BACKUP_DATABASE_STATE_SQL.startsWith(
        coreServices.BACKUP_DATABASE_STATE_SQL,
      ),
    ).toBe(true);
    expect(pgDumpToFile).toHaveBeenCalledOnce();
    expect(manifest.labels).toEqual(LABELS);
    expect(existsSync(join(backupsRoot(), NAME, "manifest.json"))).toBe(true);
    expect(held()).toEqual([]);
  });

  it("requires the update's fence to be prepared", async () => {
    preparedFences(() => []);
    await refusedBeforeAnything(
      underHostLease(),
      `Update ${UPDATE} holds no prepared data-manager fence; its pre-update backup is taken only under that fence`,
    );
  });

  it("requires the fence the read lists to be the one it found held", async () => {
    preparedFences(() => [ownFence()], { fenceHeld: false });
    await refusedBeforeAnything(underHostLease(), `Update ${UPDATE} holds no prepared`);
  });

  it.each<[string, (own: Fence) => Fence[]]>([
    ["another maintenance's", (own) => [{ ...own, maintenanceId: OTHER }]],
    ["another candidate's", (own) => [{ ...own, candidateId: OTHER }]],
    ["another fence id's", (own) => [{ ...own, fenceId: OTHER }]],
    ["another operation's", (own) => [{ ...own, operationKey: `opk1_${"x".repeat(24)}` }]],
    ["the agent's", (own) => [{ ...own, executor: "ops-agent" }]],
    ["the API principal's", (own) => [{ ...own, principal: "api" }]],
    ["an ownerless", (own) => [{ ...own, executor: null, principal: null }]],
    ["a second fence beside its own and", (own) => [own, { ...own, maintenanceId: OTHER }]],
  ])("refuses %s fence before anything is written", async (_name, fences) => {
    preparedFences(() => fences(ownFence()));
    await refusedBeforeAnything(
      underHostLease(),
      "A configuration maintenance holds the data-manager fence; take the backup after it settles",
    );
  });

  it("still refuses a restored database that waits for its replay", async () => {
    preparedFences(() => [ownFence()], { replayPending: true });
    await refusedBeforeAnything(
      underHostLease(),
      "A restored database is waiting for its erasures to be replayed",
    );
  });

  it.each([
    ["not hex", "zz"],
    ["not JSON", Buffer.from("{").toString("hex")],
    ["not a list of fences", Buffer.from('[{"maintenanceId":1}]').toString("hex")],
  ])("refuses a fence listing that is %s", async (_name, listing) => {
    preparedFences(() => [ownFence()], { listing });
    const refusal = underHostLease();
    await expect(refusal).rejects.toThrow("Database state unavailable");
    expect(pgDumpToFile).not.toHaveBeenCalled();
    expect(existsSync(join(backupsRoot(), NAME))).toBe(false);
  });

  it("refuses outside the update's host lease", async () => {
    preparedFences(() => []);
    await refusedBeforeAnything(
      createBackup({
        rootDir: root,
        name: NAME,
        serviceIds: ["postgis"],
        labels: LABELS,
        hostUpdateId: UPDATE,
      }),
      "A host update's pre-update backup is taken under the update's host lease",
    );
    expect(reads).toEqual([]);
  });

  it.each<[string, Partial<Parameters<typeof createBackup>[0]>, string]>([
    [
      "another name",
      { name: "pre-update-elsewhere" },
      `is not the pre-update backup of update ${UPDATE}`,
    ],
    [
      "no pre-update purpose",
      { labels: { ...LABELS, "openmapx.purpose": "manual" } },
      `is not the pre-update backup of update ${UPDATE}`,
    ],
    [
      "another update's job",
      { labels: { ...LABELS, "openmapx.job": OTHER } },
      `is not the pre-update backup of update ${UPDATE}`,
    ],
    ["no labels", { labels: undefined }, `is not the pre-update backup of update ${UPDATE}`],
    [
      "an update id that is not a lowercase UUID",
      { hostUpdateId: UPDATE.toUpperCase(), name: `pre-update-${UPDATE.toUpperCase()}` },
      "The host update id must be a lowercase UUID",
    ],
  ])("refuses %s before reading the database", async (_name, options, message) => {
    preparedFences(() => [ownFence()]);
    await refusedBeforeAnything(underHostLease(options), message);
    expect(reads).toEqual([]);
  });

  it("refuses when it would dump no platform database", async () => {
    await refusedBeforeAnything(
      underHostLease(),
      "A host update's pre-update backup dumps the platform database",
    );
    expect(reads).toEqual([]);
  });

  it("leaves every other backup refusing a prepared fence, even the update's own under its lease", async () => {
    preparedFences(() => [ownFence()]);
    await refusedBeforeAnything(
      underHostLease({ hostUpdateId: undefined }),
      "A configuration maintenance holds the data-manager fence; take the backup after it settles",
    );
    expect(reads).toEqual([coreServices.BACKUP_DATABASE_STATE_SQL]);
  });
});

it("reads no database state for a backup that dumps no platform database", async () => {
  const measure = vi.fn(
    measureReturns({
      filesystems: [{ id: "backups", sharedWith: [], totalBytes: 100 * GiB, freeBytes: 50 * GiB }],
    }),
  );
  await createBackup({
    rootDir: root,
    name: "b",
    serviceIds: ["postgis"],
    measureStorage: measure,
  });
  expect(composeCalls().some((args) => args.includes("psql"))).toBe(false);
  expect(measure).toHaveBeenCalledOnce();
});

it("refuses an instance backup that dumps no platform database before stopping anything", async () => {
  const refusal = createBackup({ rootDir: root, name: "undumped" });
  await expect(refusal).rejects.toBeInstanceOf(BackupPreflightError);
  await expect(refusal).rejects.toThrow("An instance backup needs the platform database dump");
  expect(existsSync(join(backupsRoot(), "undumped"))).toBe(false);
  expect(composeCalls().some((args) => args.includes("psql"))).toBe(false);
  expect(events.some((event) => event.startsWith("stop"))).toBe(false);
  expect(held()).toEqual([]);
});

it("refuses when the estimate would leave the backups filesystem critical, found through a shared entry", async () => {
  writeValidBackup("older", { scope: "instance", totalBytes: 10 * GiB });
  const measure = vi.fn(
    measureReturns({
      filesystems: [
        { id: "data", sharedWith: ["backups"], totalBytes: 100 * GiB, freeBytes: 14 * GiB },
      ],
    }),
  );
  await expect(createBackup({ rootDir: root, name: "b", measureStorage: measure })).rejects.toThrow(
    /Not enough free space for a backup: 14\.00 GB free on the backups filesystem, about 12\.00 GB needed/,
  );
  expect(measure).toHaveBeenCalledWith({ backups: backupsRoot() });
  expect(existsSync(join(backupsRoot(), "b"))).toBe(false);
  expect(events).toEqual([]);
});

it("estimates from the newest backup of the same scope only", async () => {
  dumpAndTwoTarServices();
  writeValidBackup("older", { scope: "services", totalBytes: 10 * GiB });
  const measure = measureReturns({
    filesystems: [{ id: "backups", sharedWith: [], totalBytes: 100 * GiB, freeBytes: 14 * GiB }],
  });
  await expect(
    createBackup({ rootDir: root, name: "b", measureStorage: measure }),
  ).resolves.toMatchObject({ name: "b" });
});

it("refuses a backups filesystem already below its critical reserve with no earlier backup", async () => {
  const measure = measureReturns({
    filesystems: [{ id: "backups", sharedWith: [], totalBytes: 100 * GiB, freeBytes: 2 * GiB }],
  });
  await expect(createBackup({ rootDir: root, name: "b", measureStorage: measure })).rejects.toThrow(
    "Not enough free space for a backup: 2.00 GB free on the backups filesystem, about 0 B needed",
  );
});

it("measures the nearest existing directory before the backups directory exists", async () => {
  const measure = vi.fn(
    measureReturns({
      filesystems: [{ id: "backups", sharedWith: [], totalBytes: 100 * GiB, freeBytes: 50 * GiB }],
    }),
  );
  await assertBackupPreflight({
    infraDir: join(root, "infra/docker"),
    scope: "instance",
    estimateBytes: 0,
    measure,
  });
  expect(measure).toHaveBeenCalledWith({ backups: join(root, "infra/docker") });
});

it("refuses when the backups filesystem cannot be measured", async () => {
  const measure = measureReturns({ filesystems: [] });
  const refusal = createBackup({ rootDir: root, name: "b", measureStorage: measure });
  await expect(refusal).rejects.toBeInstanceOf(BackupPreflightError);
  await expect(refusal).rejects.toThrow(
    `The backups filesystem at ${join(root, "infra/docker")} could not be measured; its free space is unknown`,
  );
  expect(existsSync(join(backupsRoot(), "b"))).toBe(false);
  expect(pgDumpToFile).not.toHaveBeenCalled();
});

it("measures the backups filesystem through the host's statfs", async () => {
  const { measureStorage: realMeasure } =
    await vi.importActual<typeof import("@openmapx/core/storage")>("@openmapx/core/storage");
  const statfs = vi.fn(async () => ({
    bsize: 4096,
    blocks: (100 * GiB) / 4096,
    bavail: (2 * GiB) / 4096,
    files: 0,
    ffree: 0,
  }));
  const measure: typeof measureStorage = (roots) =>
    realMeasure(roots, { statfs, stat: async () => ({ dev: 1 }) });
  await expect(createBackup({ rootDir: root, name: "b", measureStorage: measure })).rejects.toThrow(
    "Not enough free space for a backup: 2.00 GB free on the backups filesystem, about 0 B needed",
  );
  expect(statfs).toHaveBeenCalledWith(join(root, "infra/docker"));
});

it("passes the archive helper the pinned image it resolved", async () => {
  await createBackup({ rootDir: root, name: "b", serviceIds: ["postgis"] });
  expect(vi.mocked(tarVolumeToFile).mock.calls[0]?.[4]).toEqual({ helperImage: HELPER });
});

/** A backup whose retention ended, with one archive beside its manifest. */
function writeExpiredBackup(name: string) {
  writeManifestFixture(
    name,
    formatOneManifest({ name, createdAt: "2026-01-01T00:00:00.000Z", services: [] }),
  );
  writeFileSync(join(backupsRoot(), name, "x.tar.gz"), "synthetic archive", { mode: 0o600 });
}

/**
 * A member the prune inventory refuses. Others may write it, which stands in
 * for a member owned by another user: creating one of those needs root.
 */
function unsafeMember(name: string, file: string) {
  chmodSync(join(backupsRoot(), name, file), 0o666);
}

it("deletes every other expired backup when one cannot be inspected, and records the problem", async () => {
  writeExpiredBackup("old1");
  writeExpiredBackup("old2");
  unsafeMember("old1", "x.tar.gz");
  const result = await pruneExpiredBackups({ rootDir: root, retentionDays: 30 });
  expect(result).toMatchObject({ deleted: ["old2"], problems: ["old1"] });
  expect(existsSync(join(backupsRoot(), "old1"))).toBe(true);
  expect(coreServices.readBackupChecks(infraDir()).lastPrune).toMatchObject({
    ok: false,
    problems: ["old1"],
  });
});

it("records an entry outside the backup-name pattern as an unlisted entry and leaves it", async () => {
  writeExpiredBackup("old2");
  mkdirSync(join(backupsRoot(), "has space"), { mode: 0o700 });
  const result = await pruneExpiredBackups({ rootDir: root, retentionDays: 30 });
  expect(result).toMatchObject({ deleted: ["old2"], problems: ["unlisted entry"] });
  expect(existsSync(join(backupsRoot(), "has space"))).toBe(true);
});

it("removes import leftovers it finds under the lock", async () => {
  mkdirSync(join(backupsRoot(), ".import-0123456789abcdef"), { recursive: true, mode: 0o700 });
  writeFileSync(join(backupsRoot(), ".import-0123456789abcdef", "manifest.json"), "{}");
  writeFileSync(join(backupsRoot(), ".backup-store.lock"), "{}", { mode: 0o600 });
  const result = await pruneExpiredBackups({ rootDir: root, retentionDays: 30 });
  expect(existsSync(join(backupsRoot(), ".import-0123456789abcdef"))).toBe(false);
  expect(existsSync(join(backupsRoot(), ".backup-store.lock"))).toBe(true);
  expect(result.problems).toEqual([]);
  expect(coreServices.readBackupChecks(infraDir()).lastPrune).toMatchObject({ ok: true });
});

it("leaves an import leftover that is a link and records it", async () => {
  mkdirSync(join(root, "elsewhere"), { mode: 0o700 });
  mkdirSync(backupsRoot(), { recursive: true, mode: 0o700 });
  symlinkSync(join(root, "elsewhere"), join(backupsRoot(), ".import-0123456789abcdef"));
  const result = await pruneExpiredBackups({ rootDir: root, retentionDays: 30 });
  expect(result.problems).toEqual(["unlisted entry"]);
  expect(existsSync(join(root, "elsewhere"))).toBe(true);
});

it("records a failed deletion and still deletes the rest", async () => {
  writeExpiredBackup("old1");
  writeExpiredBackup("old2");
  const real = filesystem.rmSync;
  vi.spyOn(filesystem, "rmSync").mockImplementation((path, options) => {
    if (String(path).endsWith(join("backups", "old1"))) throw Error("busy");
    return real(path, options);
  });
  syncBuiltinESMExports();
  const result = await pruneExpiredBackups({ rootDir: root, retentionDays: 30 });
  expect(result).toMatchObject({ deleted: ["old2"], problems: ["old1"] });
  expect(coreServices.readBackupChecks(infraDir()).lastPrune).toMatchObject({
    ok: false,
    problems: ["old1"],
  });
});

it("records a create's closing prune as a prune", async () => {
  await createBackup({ rootDir: root, name: "b1", serviceIds: ["postgis"] });
  expect(coreServices.readBackupChecks(infraDir()).lastPrune).toMatchObject({ ok: true });
});

it("prunes after a timer run's backup, by the age limit read at its start and around a running copy", async () => {
  dumpAndTwoTarServices();
  const env = join(infraDir(), ".env");
  const settings = readFileSync(env, "utf8");
  writeFileSync(env, `${settings}RETENTION_BACKUP_DAYS=90\nBACKUPS_VERIFY_WEEKLY=false\n`);
  coreServices.ensureInstanceId(infraDir());
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  for (const [name, days] of [
    ["expired", 100],
    ["copied", 100],
    ["valid", 40],
  ] as const)
    writeManifestFixture(name, formatOneManifest({ name, createdAt: daysAgo(days), services: [] }));
  vi.mocked(pgDumpToFile).mockImplementation(async (_ctx, _service, _user, _db, output) => {
    writeFileSync(output, "synthetic SQL");
    writeFileSync(env, settings);
  });
  const docker = vi.mocked(execa).getMockImplementation();
  if (!docker) throw Error("Missing Docker fixture");
  vi.mocked(execa).mockImplementation(((command: string, args: string[], options: unknown) => {
    const answer = (stdout: string) => Promise.resolve({ exitCode: 0, stdout, stderr: "" });
    const sql = args.at(-1) ?? "";
    if (sql.includes("backup.copy.run")) return answer('{"reading":["copied"]}');
    if (sql.includes("WITH due AS") || sql.includes("UPDATE public.admin_job"))
      return answer("6f1e2d3c-4b5a-4987-8a6b-5c4d3e2f1a0b");
    if (sql.includes("backup.schedule.run")) return answer("null");
    if (args.includes("ps"))
      return answer('{"Service":"postgis","State":"running","Name":"openmapx-postgis"}');
    return Reflect.apply(docker, undefined, [command, args, options]);
  }) as never);

  const program = new Command();
  registerBackupCommands(program);
  await program.parseAsync(["backup", "run-due"], { from: "user" });

  expect(pgDumpToFile).toHaveBeenCalledTimes(1);
  expect(
    ["expired", "copied", "valid"].filter((name) => existsSync(join(backupsRoot(), name))),
  ).toEqual(["copied", "valid"]);
});

it("records the integrity of a new backup, which it computed by reading each finished file", async () => {
  dumpAndTwoTarServices();
  const before = Date.now();
  const { manifest } = await createBackup({ rootDir: root, name: "fresh" });
  const record = coreServices.readBackupChecks(infraDir());
  expect(record.backups.fresh).toEqual({
    components: coreServices.componentDigests(manifest),
    integrity: { at: expect.any(String), ok: true },
    restoreTest: null,
  });
  expect(Date.parse(record.backups.fresh?.integrity?.at ?? "")).toBeGreaterThanOrEqual(before);
  expect(coreServices.checksFor(record, manifest)?.integrity?.ok).toBe(true);
});

it("verifies a backup's files and its recovery kit on demand and records the result", async () => {
  dumpAndTwoTarServices();
  await createBackup({ rootDir: root, name: "checked" });
  await coreServices.updateBackupChecks(infraDir(), (record) => {
    delete record.backups.checked;
  });
  const result = await verifyBackup("checked", { rootDir: root });
  expect(result).toMatchObject({ integrity: { ok: true }, problems: [], recorded: true });
  expect(coreServices.readBackupChecks(infraDir()).backups.checked?.integrity).toEqual(
    result.integrity,
  );
});

it("records a failed verification naming the changed file and keeps the restore test", async () => {
  dumpAndTwoTarServices();
  const { manifest } = await createBackup({ rootDir: root, name: "changed" });
  const restoreTest = { at: "2026-12-01T00:00:00.000Z", ok: true, durationMs: 5, skipped: null };
  await coreServices.updateBackupChecks(infraDir(), (record) => {
    const entry = record.backups.changed;
    if (entry) entry.restoreTest = restoreTest;
  });
  const archive = manifest.components.find((component) => component.kind === "volume");
  if (!archive) throw Error("Missing archive");
  const path = join(backupsRoot(), "changed", archive.file);
  const bytes = readFileSync(path);
  bytes[0] = (bytes[0] ?? 0) ^ 0xff;
  chmodSync(path, 0o600);
  writeFileSync(path, bytes);
  const result = await verifyBackup("changed", { rootDir: root });
  expect(result.integrity.ok).toBe(false);
  expect(result.problems).toEqual([`${archive.file} has another digest`]);
  expect(coreServices.readBackupChecks(infraDir()).backups.changed).toMatchObject({
    integrity: { ok: false },
    restoreTest,
  });
});

it("fails the integrity of a backup whose kit does not read as a kit, or whose foreign file is missing", async () => {
  dumpAndTwoTarServices();
  await createBackup({ rootDir: root, name: "kit" });
  const directory = join(backupsRoot(), "kit");
  const kit = Buffer.from("not a tar archive");
  chmodSync(join(directory, "recovery-kit.tar"), 0o600);
  writeFileSync(join(directory, "recovery-kit.tar"), kit);
  const raw = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
  for (const component of raw.components)
    if (component.kind === "recovery-kit") {
      component.sizeBytes = kit.length;
      component.sha256 = createHash("sha256").update(kit).digest("hex");
    }
  raw.components.push({
    kind: "search-index",
    file: "search-index.bin",
    sizeBytes: 1,
    sha256: "c".repeat(64),
  });
  chmodSync(join(directory, "manifest.json"), 0o600);
  writeFileSync(join(directory, "manifest.json"), JSON.stringify(raw));
  const result = await verifyBackup("kit", { rootDir: root });
  expect(result.integrity.ok).toBe(false);
  expect(result.problems).toEqual(["search-index.bin is missing or not a regular file"]);
  rmSync(join(directory, "manifest.json"));
  raw.components.pop();
  writeFileSync(join(directory, "manifest.json"), JSON.stringify(raw));
  const kitOnly = await verifyBackup("kit", { rootDir: root });
  expect(kitOnly.integrity.ok).toBe(false);
  expect(kitOnly.problems).toEqual([
    expect.stringMatching(/^recovery-kit\.tar does not read as a recovery kit: /),
  ]);
});

it("refuses to verify a backup whose manifest names another backup", async () => {
  dumpAndTwoTarServices();
  await createBackup({ rootDir: root, name: "named" });
  const directory = join(backupsRoot(), "named");
  const raw = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
  rmSync(join(directory, "manifest.json"));
  writeFileSync(join(directory, "manifest.json"), JSON.stringify({ ...raw, name: "other" }));
  await expect(verifyBackup("named", { rootDir: root })).rejects.toThrow("names another backup");
});

const EXTENSION = "sample-ext";

/** The installed `sample-ext`, each of its services in a repository of its own, and an update of it. */
function installedExtension(
  state: "enabled" | "disabled",
  manifests: Array<{ id: string } & Record<string, unknown>>,
) {
  const infra = infraDir();
  coreServices.prepareHostStores(infra);
  const { community } = coreServices.hostStatePaths(infra);
  const commit = "a".repeat(40);
  const transactionId = `txn1_${"b".repeat(24)}`;
  const services: Array<{ repo: string; ref: string; service: string }> = [];
  const repositories: coreServices.ExtensionDecision["repositories"] = {};
  for (const manifest of manifests) {
    const url = `https://example.test/${manifest.id}.git`;
    const repository = createHash("sha256").update(url).digest("hex").slice(0, 16);
    const checkout = join(community, repository, "svc");
    mkdirSync(checkout, { recursive: true });
    const bytes = Buffer.from(
      JSON.stringify({
        name: manifest.id,
        version: "1.0.0",
        platform: "1.0",
        quality: "community",
        container: {
          image: "registry.example.test/maps",
          tag: "1",
          digest: `sha256:${"a".repeat(64)}`,
          memory: "256m",
        },
        ...manifest,
      }),
    );
    writeFileSync(join(checkout, "service.json"), bytes);
    const recorded = [{ path: "svc", sha256: coreServices.manifestSha256(bytes) }];
    writeFileSync(
      join(community, coreServices.communityRecordFileName(repository)),
      JSON.stringify({
        version: 1,
        repository,
        url,
        commit,
        extensionId: EXTENSION,
        manifests: recorded,
        approvedGrants: {},
        pending: null,
      }),
      { mode: 0o600 },
    );
    services.push({ repo: url, ref: commit, service: manifest.id });
    repositories[repository] = {
      commit,
      transactionId,
      digest: coreServices.sha256Hex(Buffer.from(coreServices.fingerprintJson(recorded))),
    };
  }
  const stable: coreServices.ExtensionRecord = {
    version: 1,
    id: EXTENSION,
    pending: null,
    previous: null,
    next: {
      state,
      transactionId,
      manifest: {
        id: EXTENSION,
        name: EXTENSION,
        version: "1.0.0",
        platform: "1.0",
        services,
      },
      sourceUrl: "https://example.test/ext.json",
      sourceTrust: "community",
      approvedGrants: {},
      settingsRef: null,
      integrations: {},
      repositories,
    },
  };
  coreServices.writeExtensionRecord(infra, stable);
  const txn = `txn1_${"c".repeat(24)}`;
  const update: coreServices.ExtensionRecord = {
    ...stable,
    previous: stable.next,
    next: { ...stable.next, state: "enabled", transactionId: txn },
    pending: {
      action: "update",
      transactionId: txn,
      phase: "prepared",
      selectionBefore: { source: "file", roots: [] },
      runningBefore: [],
      addedRoots: [],
      resourcesBefore: { volumes: [], networks: [], roles: [], schemas: [] },
    },
  };
  mkdirSync(join(infra, "backups"), { recursive: true });
  return { infra, stable, update };
}

/** Docker as it answers during an extension update: which services run and which volumes exist. */
function dockerWith(running: () => string[], volumes: string[]) {
  const normal = vi.mocked(execa).getMockImplementation();
  if (!normal) throw Error("missing mock");
  vi.mocked(execa).mockImplementation(((cmd: string, args: string[], options: unknown) => {
    const answer = (stdout: string) => Promise.resolve({ exitCode: 0, stdout, stderr: "" });
    if (args.includes("ps"))
      return answer(
        JSON.stringify(
          [...new Set(["postgis", ...running()])].map((Service) => ({
            Service,
            State: "running",
            Name: `openmapx-${Service}`,
          })),
        ),
      );
    if (args[0] === "volume" && args[1] === "ls") return answer(volumes.join("\n"));
    return Reflect.apply(normal, undefined, [cmd, args, options]);
  }) as never);
}

it.each([true, false])(
  "restores only a running backup target after interruption (running=%s)",
  async (initial) => {
    dumpAndTwoTarServices({
      fenceHeld: false,
      replayPending: false,
      installedExtensions: [{ id: "sample-ext", version: "1.0.0" }],
    });
    const svc = "sample-service";
    const id = EXTENSION;
    const {
      infra,
      stable,
      update: intent,
    } = installedExtension("enabled", [
      {
        id: svc,
        volumes: [
          {
            name: "openmapx-sample-service-data",
            mountAt: "/data",
            backup: true,
            backupMode: "tar",
          },
        ],
      },
    ]);
    vi.stubEnv("OPENMAPX_ENABLED_SERVICES", "postgis,sample-service");

    const registry = new coreServices.ServiceRegistry({ rootDir: root });
    await registry.load();
    registry.applyEnabledIds(new Set(["postgis", svc]));
    let running = initial;
    let crashed: coreServices.ExtensionRecord | null = null;
    dockerWith(() => (running ? [svc] : []), ["fixture_openmapx-sample-service-data"]);
    const normal = vi.mocked(execa).getMockImplementation();
    if (!normal) throw Error("missing mock");
    vi.mocked(execa).mockImplementation(((cmd: string, args: string[], options: unknown) => {
      if (args.includes("stop")) running = false;
      if (args.includes("start")) running = true;
      return Reflect.apply(normal, undefined, [cmd, args, options]);
    }) as never);

    vi.mocked(tarVolumeToFile).mockImplementationOnce(async () => {
      expect(leaseOf(svc)?.ownerKind).toBe("extension.update");
      expect(running).toBe(false);
      crashed = coreServices.readExtensionRecord(infra, id);
      throw Error("archive interrupted");
    });
    const targets = ["postgis", svc];
    await coreServices.withBackupStoreLock(infra, () =>
      withHostTargets({ kind: "extension.update", targets }, async () => {
        await expect(prepareExtensionBackup(intent, registry, [])).rejects.toThrow(
          "archive interrupted",
        );
        expect(crashed).toMatchObject({
          pending: {
            runningBefore: ["postgis", ...(initial ? [svc] : [])],
            backup: { complete: false, services: [svc] },
          },
        });
        expect(coreServices.readExtensionRecord(infra, id)).toEqual(crashed);
        // Reproduce SIGKILL before the archive's in-process restart.
        running = false;
        events.length = 0;
        expect(await recoverExtensionBackup(id)).toBe(true);
        expect(await recoverExtensionBackup(id)).toBe(false);
        expect(events).toEqual(initial ? [`start:${svc}`] : []);
        expect(running).toBe(initial);
        expect(coreServices.readExtensionRecord(infra, id)).toEqual(stable);
        expect(tarVolumeToFile).toHaveBeenCalledTimes(1);
        // A fresh operator request may now run. Its successful backup is
        // service-scoped and recovery never archives it a second time.
        const retry = {
          ...intent,
          pending: intent.pending ? { ...intent.pending, backup: undefined } : null,
        };
        await prepareExtensionBackup(retry, registry, []);
        const backup = coreServices.readExtensionRecord(infra, id)?.pending?.backup;
        if (!backup?.complete) throw Error("Missing published backup");
        const manifest = readBackupManifest(join(infra, "backups", backup.name, "manifest.json"));
        expect(manifest.scope).toBe("services");
        expect(manifest.labels).toMatchObject({
          "openmapx.purpose": "pre-extension-update",
          "openmapx.extension": id,
        });
        expect(manifest.services.map((s) => s.id).sort()).toEqual(["postgis", svc]);
        expect(await recoverExtensionBackup(id)).toBe(false);
        expect(tarVolumeToFile).toHaveBeenCalledTimes(2);
      }),
    );
  },
);

it.each([
  { state: "disabled", databaseRuns: false },
  { state: "enabled", databaseRuns: true },
] as const)(
  "backs up every volume the extension has or uses again before an update (%o)",
  async ({ state, databaseRuns }) => {
    dumpAndTwoTarServices({
      fenceHeld: false,
      replayPending: false,
      installedExtensions: [{ id: EXTENSION, version: "1.0.0" }],
    });
    const volume = (
      name: string,
      more: Partial<coreServices.ServiceVolume> = {},
    ): coreServices.ServiceVolume => ({
      name: `openmapx-sample-${name}`,
      mountAt: `/${name}`,
      backup: true,
      backupMode: "tar",
      ...more,
    });
    const { infra, update } = installedExtension(state, [
      {
        id: "sample-service",
        volumes: [
          volume("service-files"),
          volume("service-new"),
          volume("service-cache", { backup: false, backupMode: undefined }),
        ],
      },
      {
        id: "sample-database",
        container: {
          image: "registry.example.test/postgres",
          tag: "17",
          digest: `sha256:${"a".repeat(64)}`,
          memory: "256m",
          environment: { POSTGRES_USER: "sample", POSTGRES_DB: "sample" },
        },
        volumes: [volume("database-pgdata", { backupMode: "pg_dump" })],
      },
      { id: "sample-unused", volumes: [volume("unused-data")] },
      // This release does not support the extension protocol the service needs.
      {
        id: "sample-future",
        platform: "99.0",
        volumes: [
          volume("future-data"),
          volume("future-cache", { backup: undefined, backupMode: undefined }),
          volume("future-index", { backup: false, backupMode: undefined }),
        ],
      },
    ]);
    dockerWith(
      () => ["postgis", ...(databaseRuns ? ["sample-database"] : [])],
      [
        "service-files",
        "service-cache",
        "database-pgdata",
        "future-data",
        "future-cache",
        "future-index",
        "service-old",
        "returning-pgdata",
        "returning-cache",
      ].map((name) => `fixture_openmapx-sample-${name}`),
    );
    const database = {
      image: "registry.example.test/postgres",
      tag: "18",
      environment: { POSTGRES_USER: "sample", POSTGRES_DB: "sample" },
    };
    // Versions before the installed one left volumes that the new version uses again.
    const incoming = [
      { id: "sample-service", volumes: [volume("service-files"), volume("service-old")] },
      {
        id: "sample-returning",
        volumes: [
          volume("returning-pgdata", { backupMode: "pg_dump" }),
          volume("returning-new"),
          volume("returning-cache", { backup: false, backupMode: undefined }),
        ],
      },
    ].map(
      (manifest): coreServices.ServiceManifest => ({
        name: manifest.id,
        version: "2.0.0",
        quality: "community",
        container: database,
        ...manifest,
      }),
    );
    const registry = new coreServices.ServiceRegistry({ rootDir: root });
    await registry.load();
    expect([...registry.retiredServiceIds()]).toEqual(["sample-future"]);
    registry.applyEnabledIds(new Set(["postgis"]));
    const targets = [
      "postgis",
      ...(update.next.manifest.services ?? []).map(({ service }) => service),
      "sample-returning",
    ];
    await coreServices.withBackupStoreLock(infra, () =>
      withHostTargets({ kind: "extension.update", targets }, () =>
        prepareExtensionBackup(update, registry, incoming),
      ),
    );

    const backup = coreServices.readExtensionRecord(infra, EXTENSION)?.pending?.backup;
    expect(backup?.complete).toBe(true);
    const manifest = readBackupManifest(
      join(infra, "backups", backup?.name ?? "", "manifest.json"),
    );
    expect(manifest.services.map(({ id }) => id).sort()).toEqual([
      "postgis",
      "sample-database",
      "sample-future",
      "sample-returning",
      "sample-service",
    ]);
    expect(
      manifest.components
        .flatMap((component) => (component.kind === "volume" ? [component.resolvedName] : []))
        .sort(),
    ).toEqual([
      // Only a running database can be dumped.
      ...(databaseRuns ? [] : ["fixture_openmapx-sample-database-pgdata"]),
      "fixture_openmapx-sample-future-data",
      "fixture_openmapx-sample-returning-pgdata",
      "fixture_openmapx-sample-service-files",
      "fixture_openmapx-sample-service-old",
    ]);
    expect(vi.mocked(pgDumpToFile).mock.calls.map(([, service]) => service)).toEqual([
      "postgis",
      ...(databaseRuns ? ["sample-database"] : []),
    ]);
    expect(events.filter((event) => /^(start|stop):/.test(event))).toEqual([]);
    // Every other backup follows the service selection.
    const selected = await discoverBackupableServices({ rootDir: root });
    expect(selected.map(({ id }) => id).filter((id) => id.startsWith("sample-"))).toEqual([]);
  },
);

it("stops the installed service that still uses a volume the new version moves to another", async () => {
  dumpAndTwoTarServices({
    fenceHeld: false,
    replayPending: false,
    installedExtensions: [{ id: EXTENSION, version: "1.0.0" }],
  });
  const volume = (name: string, backup: boolean): coreServices.ServiceVolume => ({
    name: `openmapx-sample-${name}`,
    mountAt: `/${name}`,
    backup,
    ...(backup ? { backupMode: "tar" } : {}),
  });
  // Neither flags the volume it mounts. This release cannot run the second one.
  const { infra, update } = installedExtension("enabled", [
    { id: "sample-writer", volumes: [volume("written", false)] },
    { id: "sample-future", platform: "99.0", volumes: [volume("kept", false)] },
    { id: "sample-reader", volumes: [volume("own", true)] },
  ]);
  dockerWith(
    () => ["postgis", "sample-writer", "sample-reader"],
    ["written", "kept", "own"].map((name) => `fixture_openmapx-sample-${name}`),
  );
  const registry = new coreServices.ServiceRegistry({ rootDir: root });
  await registry.load();
  const installed = ["sample-writer", "sample-future", "sample-reader"];
  await coreServices.withBackupStoreLock(infra, () =>
    withHostTargets({ kind: "extension.update", targets: ["postgis", ...installed] }, () =>
      prepareExtensionBackup(update, registry, [
        {
          id: "sample-reader",
          name: "sample-reader",
          version: "2.0.0",
          quality: "community",
          container: { image: "registry.example.test/reader", tag: "2" },
          volumes: ["written", "kept", "own"].map((name) => volume(name, true)),
        },
      ]),
    ),
  );

  const backup = coreServices.readExtensionRecord(infra, EXTENSION)?.pending?.backup;
  const manifest = readBackupManifest(join(infra, "backups", backup?.name ?? "", "manifest.json"));
  expect(
    manifest.components
      .flatMap((component) =>
        component.kind === "volume" ? [[component.service, component.resolvedName]] : [],
      )
      .sort(),
  ).toEqual([
    ["sample-future", "fixture_openmapx-sample-kept"],
    ["sample-reader", "fixture_openmapx-sample-own"],
    ["sample-writer", "fixture_openmapx-sample-written"],
  ]);
  const writer = steps.filter((name) => name.includes(":sample-writer["));
  expect(writer.map((name) => name.split(":")[0])).toEqual(["stop", "archive", "start"]);
});

it("restores a stopped service and one this release cannot run from an update's backup", async () => {
  dumpAndTwoTarServices({
    fenceHeld: false,
    replayPending: false,
    installedExtensions: [{ id: EXTENSION, version: "1.0.0" }],
  });
  const volumes = (service: string) => [
    { name: `openmapx-${service}-data`, mountAt: "/data", backup: true, backupMode: "tar" },
  ];
  const services = ["sample-future", "sample-service"];
  const { infra, update } = installedExtension("disabled", [
    { id: "sample-future", platform: "99.0", volumes: volumes("sample-future") },
    { id: "sample-service", volumes: volumes("sample-service") },
  ]);
  dockerWith(
    () => ["postgis"],
    services.map((id) => `fixture_openmapx-${id}-data`),
  );
  const registry = new coreServices.ServiceRegistry({ rootDir: root });
  await registry.load();
  registry.applyEnabledIds(new Set(["postgis"]));
  await coreServices.withBackupStoreLock(infra, () =>
    withHostTargets({ kind: "extension.update", targets: ["postgis", ...services] }, () =>
      prepareExtensionBackup(update, registry, []),
    ),
  );
  const backupId = coreServices.readExtensionRecord(infra, EXTENSION)?.pending?.backup?.name ?? "";

  const normal = vi.mocked(execa).getMockImplementation();
  if (!normal) throw Error("missing mock");
  const restored: string[][] = [];
  vi.mocked(execa).mockImplementation(((cmd: string, args: string[], options: unknown) => {
    if (args[0] === "image") return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
    if (args[0] === "run") {
      expect(held()).toEqual(expect.arrayContaining(services));
      restored.push(args.filter((arg) => arg.includes(":/target/")));
      return Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
    }
    return Reflect.apply(normal, undefined, [cmd, args, options]);
  }) as never);
  await withHostTargets({ kind: "backup.restore", targets: "all" }, () =>
    restoreBackup(infra, {
      backupId,
      serviceIds: services,
      stopRunning: false,
      leaveStopped: false,
    }),
  );
  expect(restored.sort()).toEqual(services.map((id) => [`fixture_openmapx-${id}-data:/target/1`]));
});
