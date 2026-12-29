import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ReleaseProgress } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import {
  instanceStorageRoots,
  measureStorage,
  type StorageStatus,
  type Unavailable,
} from "@openmapx/core/storage";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { readBackupManifest } from "../src/lib/backup-common";
import type { AttemptLease } from "../src/release-helper/attempt";
import { stopUpdateMigration } from "../src/release-helper/migrate";
import { ProgressWriter } from "../src/release-helper/progress";
import { runResolveMode } from "../src/release-helper/resolve";
import {
  generationImages,
  revertConfirmation,
  revertRefusal,
  runRevertMode,
  UNREADABLE_ATTEMPTS,
} from "../src/release-helper/revert";
import {
  clock,
  containerIdOf,
  docker,
  type FakeContainer,
  testClock,
} from "./helpers/release-helper-docker";
import { imageIdOf } from "./helpers/release-helper-instance";
import {
  BACKUP_ID,
  composeFileOf,
  createdBy,
  HOUR,
  leaveProgress,
  nextAttempt,
  type OpenUpdate,
  openUpdate,
  PINNED,
  T0,
  U,
  writeBackup,
} from "./helpers/release-helper-update";

vi.mock("execa", async (original) => ({
  ...(await original<typeof import("execa")>()),
  execa: vi.fn((await import("./helpers/release-helper-docker")).fakeExeca),
}));

vi.mock("@openmapx/core/storage", async (original) => {
  const actual = await original<typeof import("@openmapx/core/storage")>();
  return { ...actual, measureStorage: vi.fn(actual.measureStorage) };
});

vi.mock("@openmapx/core/server", async (original) => {
  const actual = await original<typeof import("@openmapx/core/server")>();
  return {
    ...actual,
    services: {
      ...actual.services,
      makeGenerationCurrent: vi.fn(actual.services.makeGenerationCurrent),
    },
  };
});

const restores = vi.hoisted(() => ({
  calls: [] as Record<string, unknown>[],
  failOnce: false,
  /** The services whose containers the restore leaves stopped. */
  clients: [] as string[],
}));

vi.mock("../src/lib/backup-restore", async () => {
  const { existsSync: exists } = await import("node:fs");
  const { services } = await import("@openmapx/core/server");
  const { docker: host } = await import("./helpers/release-helper-docker");
  return {
    restoreBackup: vi.fn(
      async (
        infraDir: string,
        input: {
          backupId: string;
          serviceIds: string[];
          stopRunning: boolean;
          leaveStopped: boolean;
        },
      ) => {
        restores.calls.push({
          ...input,
          storeLocked: exists(services.backupStoreLockPath(infraDir)),
        });
        if (restores.failOnce) {
          restores.failOnce = false;
          throw Error("pg_restore failed");
        }
        for (const container of host.containers)
          if (restores.clients.includes(container.serviceId)) container.running = false;
        return { stopped: restores.clients };
      },
    ),
  };
});

const ENGINES = ["martin", "postgis"];
let open: OpenUpdate;

beforeEach(async () => {
  restores.calls = [];
  restores.failOnce = false;
  restores.clients = ["api", "data-manager", "martin"];
  open = await openUpdate({ roots: ["martin"] });
  // The apply replaced every pinned service and two engines, then failed its soak after the migration.
  createdBy(open, open.G1, [...PINNED, ...ENGINES]);
  leaveProgress(open, open.apply, {
    outcome: "partial",
    phase: "soaking",
    failedService: "api",
    message: "api restarted",
    services: [...PINNED, ...ENGINES].map((id) => ({ id, phase: "verified" })),
  });
  writeBackup(open);
  vi.mocked(coreServices.makeGenerationCurrent).mockClear();
  docker.calls = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(open.rootDir, { recursive: true, force: true });
});

const storage = (dockerFree: number): StorageStatus => ({
  measuredAt: new Date(T0).toISOString(),
  filesystems: [
    {
      id: "docker",
      totalBytes: 10e9,
      freeBytes: dockerFree,
      totalInodes: null,
      freeInodes: null,
      sharedWith: [],
      level: "ok",
    },
  ],
});

interface Fixture {
  backupId?: null;
  expiresAt?: string;
  manifestDigest?: string;
  generation?: string;
  pruneG0?: boolean;
  missingImages?: string[];
  dockerFree?: number;
  dumpBytes?: number;
  storage?: StorageStatus | Unavailable;
}

function setup(fixture: Fixture) {
  writeBackup(open, {
    ...(fixture.expiresAt
      ? {
          expiresAt: fixture.expiresAt,
          createdAt: new Date(Date.parse(fixture.expiresAt) - 86_400_000).toISOString(),
        }
      : {}),
    ...(fixture.manifestDigest ? { manifestDigest: fixture.manifestDigest } : {}),
    ...(fixture.generation ? { generation: fixture.generation } : {}),
    ...(fixture.dumpBytes ? { dumpBytes: fixture.dumpBytes } : {}),
  });
  if (fixture.pruneG0)
    rmSync(join(open.infraDir, coreServices.CONFIGURATION_GENERATIONS, open.G0), {
      recursive: true,
      force: true,
    });
  docker.calls = [];
  return {
    infraDir: open.infraDir,
    update: fixture.backupId === null ? { ...open.update, backupId: null } : open.update,
    missingImages: fixture.missingImages ?? [],
    storage: fixture.storage ?? storage(fixture.dockerFree ?? 5e9),
    now: new Date(T0),
  };
}

const revert = (signal = new AbortController().signal, fromStep?: coreServices.RevertStep) =>
  runRevertMode({
    rootDir: open.rootDir,
    attempt: nextAttempt(open, "revert"),
    update: open.update,
    signal,
    clock: testClock,
    ...(fromStep ? { fromStep } : {}),
  });

const resolve = () =>
  runResolveMode({
    rootDir: open.rootDir,
    attempt: nextAttempt(open, "resolve"),
    update: open.update,
    signal: new AbortController().signal,
    clock: testClock,
  });

/** A revert that restored the database, then could not recreate `web` from the original generation. */
async function failAfterRestore(): Promise<void> {
  docker.failRecreateFrom(open.G0, "web");
  await expect(revert()).resolves.toBe("unknown");
  expect(readProgress()).toMatchObject({ phase: "revert-release-services" });
  docker.failingRecreates = [];
  expect(restoreCalls()).toHaveLength(1);
}

const expireBackup = () => writeBackup(open, { expiresAt: new Date(T0 - 1).toISOString() });

const readProgress = (): ReleaseProgress =>
  JSON.parse(
    readFileSync(
      join(coreServices.releaseUpdateDirectory(open.infraDir, U), "progress.json"),
      "utf8",
    ),
  );

const imageOf = (revisionId: string, serviceId: string): string =>
  String(
    parseYaml(readFileSync(composeFileOf(open.infraDir, revisionId), "utf8")).services[serviceId]
      .image,
  );

const restoreCalls = () => restores.calls;
const makeGenerationCurrentCalls = () =>
  vi
    .mocked(coreServices.makeGenerationCurrent)
    .mock.calls.filter(([, revisionId]) => revisionId === open.G0).length;

function recordedPhases() {
  const record = vi.spyOn(ProgressWriter.prototype, "record");
  return () =>
    record.mock.calls.flatMap(([change]) => (change.phase === undefined ? [] : [change.phase]));
}

/** Kills the helper once the step after `step` begins: that record and every later one throw. */
function killAfterStep(step: 4) {
  const next = { 4: "revert-start" }[step];
  const original = ProgressWriter.prototype.record;
  let dead = false;
  const spy = vi.spyOn(ProgressWriter.prototype, "record").mockImplementation(function (
    this: ProgressWriter,
    change,
  ) {
    if (dead || change.phase === next) {
      dead = true;
      throw Error("killed");
    }
    return original.call(this, change);
  });
  return () => spy.mockRestore();
}

it.each<[string, Fixture]>([
  ["no_backup", { backupId: null }],
  ["backup_expired", { expiresAt: "2020-01-01T00:00:00.000Z" }],
  ["backup_release", { manifestDigest: "f".repeat(64) }],
  ["backup_generation", { generation: `cfg1_${"x".repeat(43)}` }],
  ["generation_pruned", { pruneG0: true }],
  ["images_missing", { missingImages: [`ghcr.io/openmapx/martin@sha256:${"1".repeat(64)}`] }],
  ["storage_low", { dockerFree: 1e9, dumpBytes: 4e8 }],
  ["storage_low", { storage: { unavailable: "statfs_failed" } }],
])("refuses %s before any effect", (code, fixture) => {
  expect(revertRefusal(setup(fixture))?.code).toBe(code);
  expect(docker.calls).toEqual([]);
});

it("refuses a backup that is missing", () => {
  const input = setup({});
  rmSync(join(open.infraDir, "backups", BACKUP_ID), { recursive: true, force: true });
  expect(revertRefusal(input)).toMatchObject({ code: "backup_missing" });
});

it("names the missing images", () => {
  const image = `ghcr.io/openmapx/martin@sha256:${"1".repeat(64)}`;
  expect(revertRefusal(setup({ missingImages: [image] }))?.message).toContain(image);
});

it("allows the revert while the free space less three times the dump stays above critical", () => {
  expect(revertRefusal(setup({ dockerFree: 1e9, dumpBytes: 1e8 }))).toBeNull();
});

it("accepts the pre-update backup the update job takes, labelled with its target release", () => {
  const input = setup({});
  const manifest = readBackupManifest(join(open.infraDir, "backups", BACKUP_ID, "manifest.json"));
  expect(manifest.scope).toBe("services");
  expect(manifest.labels["openmapx.targetRelease"]).toBe("v1.0.2");
  expect(revertRefusal(input)).toBeNull();
});

it("counts only the platform database's dump against the free space", () => {
  const input = setup({ dockerFree: 1e9, dumpBytes: 1e8 });
  const path = join(open.infraDir, "backups", BACKUP_ID, "manifest.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  manifest.services.push({ id: "timeline", version: "1" });
  manifest.components.push(
    {
      kind: "volume",
      service: "postgis",
      volume: "postgis-files",
      resolvedName: "openmapx_postgis-files",
      file: "postgis-files.tar.gz",
      sizeBytes: 4e8,
      sha256: "b".repeat(64),
    },
    {
      kind: "database",
      service: "timeline",
      volume: "timeline-db",
      file: "timeline.dump",
      sizeBytes: 4e8,
      sha256: "c".repeat(64),
      postgresUser: "postgres",
      postgresDb: "timeline",
    },
  );
  rmSync(path);
  writeFileSync(path, JSON.stringify(manifest), { mode: 0o600 });
  expect(revertRefusal(input)).toBeNull();
});

it("skips the free-space rule when the Docker filesystem is not measured", () => {
  expect(
    revertRefusal(setup({ storage: { measuredAt: new Date(T0).toISOString(), filesystems: [] } })),
  ).toBeNull();
});

it("checks only the original generation and its images once the restore is done", () => {
  const input = setup({ backupId: null });
  expect(revertRefusal({ ...input, restored: true })).toBeNull();
  expect(revertRefusal({ ...input, restored: true, missingImages: ["x"] })?.code).toBe(
    "images_missing",
  );
});

it("checks every image G0 runs, not only the five release images", async () => {
  const images = await generationImages(open.infraDir, open.G0);
  expect(images).toEqual(
    expect.arrayContaining([
      imageOf(open.G0, "martin"),
      imageOf(open.G0, "postgis"),
      imageOf(open.G0, "api"),
    ]),
  );
  expect(images).not.toContain(imageOf(open.G1, "api"));
});

it("runs the six steps in order with the restore leaving clients stopped, under the store lock", async () => {
  const steps = recordedPhases();
  await expect(revert()).resolves.toBe("reverted");
  expect(steps()).toEqual([
    "reverting",
    "revert-engines",
    "revert-restore",
    "revert-restored",
    "revert-release-services",
    "revert-start",
    "soaking",
  ]);
  expect(restoreCalls()).toEqual([
    {
      backupId: BACKUP_ID,
      hostRevertUpdateId: open.update.updateId,
      serviceIds: ["postgis"],
      stopRunning: true,
      leaveStopped: true,
      storeLocked: true,
    },
  ]);
  expect(docker.recreatedFrom(open.G0)).toEqual([
    "postgis",
    "martin",
    "api",
    "web",
    "transitous-runner",
    "data-manager",
  ]);
  expect(docker.recreatedFrom(open.G0).slice(-4)).toEqual([
    "api",
    "web",
    "transitous-runner",
    "data-manager",
  ]);
  // The client the restore stopped and no step recreated is started again.
  expect(docker.ups).toEqual([["martin"]]);
  expect(coreServices.currentConfigurationGeneration(open.infraDir)).toBe(open.G0);
  expect(readProgress()).toMatchObject({ outcome: "reverted", message: null });
  expect(
    JSON.parse(readFileSync(coreServices.updateStatusPath(open.infraDir), "utf8")),
  ).toMatchObject({
    state: "none",
    outcome: "reverted",
  });
});

it("reverts when a container it listed is removed before Docker inspects it", async () => {
  const gone = {
    id: "e".repeat(64),
    serviceId: "api",
    image: `sha256:${"e".repeat(64)}`,
    running: true,
    labels: {
      "com.docker.compose.project": "openmapx",
      "com.docker.compose.service": "api",
      "com.docker.compose.oneoff": "True",
    },
  };
  let removals = 0;
  // Every listing finds the one-off and every inspect after it finds it gone.
  docker.onCall = (args) => {
    if (args[0] !== "container") return;
    if (args[1] === "ls" && !docker.containers.includes(gone)) docker.containers.push(gone);
    if (args[1] === "inspect" && args.includes(gone.id)) {
      docker.containers = docker.containers.filter((container) => container !== gone);
      removals++;
    }
  };
  await expect(revert()).resolves.toBe("reverted");
  expect(removals).toBeGreaterThan(0);
  expect(readProgress()).toMatchObject({ outcome: "reverted", message: null });
  expect(docker.ups).toEqual([["martin"]]);
});

it("republishes the selection when revert already points to the original", async () => {
  await pointerAtG0();
  interruptedRevert("reverting");
  coreServices.writeServiceSelectionFile(open.infraDir, ["obsolete"]);
  await expect(revert()).resolves.toBe("reverted");
  expect(coreServices.readServiceSelectionFile(open.infraDir)).toContain("martin");
});

it("makes the original generation current with the deployment's settings from .env", async () => {
  await revert();
  const [, revisionId, options] = vi.mocked(coreServices.makeGenerationCurrent).mock.calls[0] ?? [];
  expect(revisionId).toBe(open.G0);
  expect(options).toMatchObject({
    expectedCurrentRevisionId: open.G1,
    env: { DOMAIN: "maps.example.org" },
  });
});

it("watches an unchanged engine again after it exits during revert soak", async () => {
  restores.clients.push("redis");
  docker.onCall = () => {
    if (!docker.ups.length || readProgress().phase !== "soaking") return;
    const redis = docker.containers.find((container) => container.serviceId === "redis");
    if (redis) redis.running = false;
  };
  await expect(revert()).resolves.toBe("unknown");
  expect(readProgress().failedService).toBe("redis");
  await expect(revert()).resolves.toBe("unknown");
  expect(docker.ups.at(-1)).toEqual(["redis"]);
  expect(restoreCalls()).toHaveLength(1);
  docker.onCall = undefined;
  await expect(revert()).resolves.toBe("reverted");
  expect(restoreCalls()).toHaveLength(1);
});

it("continues at the restore when run again after it failed there", async () => {
  restores.failOnce = true;
  await expect(revert()).resolves.toBe("unknown");
  expect(readProgress()).toMatchObject({ phase: "revert-restore" });
  expect(readProgress().message).toMatch(/revert-restore/);
  await expect(revert()).resolves.toBe("reverted");
  expect(makeGenerationCurrentCalls()).toBe(1);
  expect(docker.recreatedFrom(open.G0).filter((id) => ENGINES.includes(id))).toEqual([
    "postgis",
    "martin",
  ]);
});

it("restores nothing when run again after step 4", async () => {
  const revive = killAfterStep(4);
  await revert().catch(() => undefined);
  revive();
  expect(readProgress()).toMatchObject({ phase: "revert-release-services", outcome: null });
  const recreated = docker.recreates.length;
  await expect(revert()).resolves.toBe("reverted");
  expect(restoreCalls()).toHaveLength(1);
  expect(docker.recreates).toHaveLength(recreated);
  expect(docker.ups).toEqual([["martin"]]);
});

it("refuses without an effect when an image of G0 is not on the host", async () => {
  docker.missing.add(imageOf(open.G0, "martin"));
  await expect(revert()).resolves.toBe("unknown");
  expect(readProgress().message).toMatch(/images_missing.*martin/);
  expect(coreServices.currentConfigurationGeneration(open.infraDir)).toBe(open.G1);
  expect(docker.recreates).toEqual([]);
  expect(restoreCalls()).toEqual([]);
});

it("refuses without an effect when the update has no backup", async () => {
  open.update = { ...open.update, backupId: null };
  await expect(revert()).resolves.toBe("unknown");
  expect(readProgress().message).toMatch(/no_backup.*openmapx update finish/);
  expect(makeGenerationCurrentCalls()).toBe(0);
  expect(docker.recreates).toEqual([]);
});

/** Labels the service's container as one another installation created from the same generation. */
function foreign(serviceId: string): void {
  const container = docker.containers.find((entry) => entry.serviceId === serviceId);
  if (!container) throw Error(`no ${serviceId} container`);
  const other = "/srv/other/infra/docker";
  container.labels["com.docker.compose.project.config_files"] = join(
    other,
    coreServices.CONFIGURATION_GENERATIONS,
    open.G0,
    coreServices.GENERATED_COMPOSE_FILE,
  );
  container.labels["com.docker.compose.project.working_dir"] =
    coreServices.configurationGenerationBasePath(other, open.G0);
}

const FOREIGN = /the service postgis but was not created from this installation's configuration/;

it("refuses another installation's database container without an effect when the update replaced no engine", async () => {
  leaveProgress(open, open.apply, {
    outcome: "partial",
    phase: "soaking",
    failedService: "api",
    message: "api restarted",
    services: PINNED.map((id) => ({ id, phase: "verified" })),
  });
  foreign("postgis");
  await expect(revert()).resolves.toBe("unknown");
  expect(readProgress().message).toMatch(FOREIGN);
  expect(makeGenerationCurrentCalls()).toBe(0);
  expect(restoreCalls()).toEqual([]);
  expect(docker.recreates).toEqual([]);
});

it.each(["revert", "resolve"] as const)(
  "refuses another installation's database container without an effect when a %s resumes at the restore",
  async (mode) => {
    await pointerAtG0();
    interruptedRevert("revert-restore");
    foreign("postgis");
    await expect(mode === "revert" ? revert() : resolve()).resolves.toBe("unknown");
    expect(readProgress()).toMatchObject({ phase: "revert-restore", outcome: "unknown" });
    expect(readProgress().message).toMatch(FOREIGN);
    expect(restoreCalls()).toEqual([]);
    expect(docker.recreates).toEqual([]);
  },
);

it("refuses another installation's container without starting it when a revert resumes at the start", async () => {
  await pointerAtG0();
  interruptedRevert("revert-start");
  const postgis = docker.containers.find((container) => container.serviceId === "postgis");
  if (postgis) postgis.running = false;
  foreign("postgis");
  await expect(revert()).resolves.toBe("unknown");
  expect(readProgress()).toMatchObject({ phase: "revert-start", outcome: "unknown" });
  expect(readProgress().message).toMatch(FOREIGN);
  expect(docker.ups).toEqual([]);
});

it.each([
  ["revert-restore", () => restoreCalls()],
  ["revert-start", () => docker.ups],
] as const)("reads the stack's containers again before %s acts on them", async (phase, effects) => {
  const original = ProgressWriter.prototype.record;
  vi.spyOn(ProgressWriter.prototype, "record").mockImplementation(function (
    this: ProgressWriter,
    change,
  ) {
    if (change.phase === phase) foreign("postgis");
    return original.call(this, change);
  });
  await expect(revert()).resolves.toBe("unknown");
  expect(readProgress()).toMatchObject({ phase, outcome: "unknown" });
  expect(readProgress().message).toMatch(FOREIGN);
  expect(effects()).toEqual([]);
});

it("ends unknown naming the phase when a release service cannot be recreated", async () => {
  docker.failRecreateFrom(open.G0, "web");
  await expect(revert()).resolves.toBe("unknown");
  expect(readProgress()).toMatchObject({ phase: "revert-release-services" });
  expect(readProgress().message).toMatch(/revert-release-services/);
});

it("words the confirmation with the backup's time", () => {
  writeBackup(open, { createdAt: "2026-12-01T04:23:00.000Z" });
  const manifest = readBackupManifest(join(open.infraDir, "backups", BACKUP_ID, "manifest.json"));
  expect(revertConfirmation(manifest)).toBe(
    "The database returns to 2026-12-01T04:23:00.000Z. Later changes are lost. Everyone must sign in again. Share links, invitations, shared list access and stored provider approvals are cleared. Check environment overrides first.",
  );
});

it("keeps the restore inside the backup store lock and releases it after", async () => {
  await revert();
  expect(existsSync(coreServices.backupStoreLockPath(open.infraDir))).toBe(false);
  expect(clock.t - T0).toBeGreaterThanOrEqual(60_000);
});

const VERIFIED = [...PINNED, ...ENGINES].map((id) => ({ id, phase: "verified" }));

async function pointerAtG0(): Promise<void> {
  await coreServices.makeGenerationCurrent(open.infraDir, open.G0, {
    expectedCurrentRevisionId: open.G1,
  });
  vi.mocked(coreServices.makeGenerationCurrent).mockClear();
}

/** A revert attempt that recorded `phase` and was then killed. */
function interruptedRevert(phase: string): void {
  leaveProgress(open, nextAttempt(open, "revert"), { phase, services: VERIFIED });
}

it.each(["revert-engines", "revert-restore"])("resumes %s after backup expiry", async (phase) => {
  await pointerAtG0();
  interruptedRevert(phase);
  expireBackup();
  await expect(revert()).resolves.toBe("reverted");
  expect(restoreCalls()).toHaveLength(1);
});

it("keeps the required backup out of expiry pruning only until restore completes", async () => {
  expireBackup();
  const candidates = () =>
    coreServices
      .backupPruneInventory(open.infraDir, 30, new Date(T0))
      .candidates.map((entry) => entry.backupId);
  expect(candidates()).toContain(BACKUP_ID);
  interruptedRevert("revert-engines");
  expect(candidates()).not.toContain(BACKUP_ID);
  interruptedRevert("revert-restored");
  expect(candidates()).toContain(BACKUP_ID);
});

it.each(["revert-restored", "revert-start", "soaking"])(
  "resumes after %s without a backup when the resolve helper could not start",
  async (phase) => {
    await pointerAtG0();
    interruptedRevert(phase);
    const attempt = nextAttempt(open, "resolve");
    coreServices.writeLauncherOutcome(open.infraDir, {
      updateId: open.update.updateId,
      attemptId: attempt.attemptId,
      outcome: "unknown",
      message: "Resolve could not start",
    });
    expect(readProgress().phase).toBe(phase);
    expireBackup();
    await expect(revert()).resolves.toBe("reverted");
    expect(restoreCalls()).toEqual([]);
  },
);

it("keeps the step a revert reached when a later one is refused, and never restores twice", async () => {
  await failAfterRestore();
  docker.missing.add(imageOf(open.G0, "martin"));
  await expect(revert()).resolves.toBe("unknown");
  expect(readProgress()).toMatchObject({ phase: "revert-release-services", outcome: "unknown" });
  expect(readProgress().message).toMatch(/images_missing/);
  docker.missing.clear();
  expireBackup();
  await expect(revert()).resolves.toBe("reverted");
  expect(restoreCalls()).toHaveLength(1);
  expect(makeGenerationCurrentCalls()).toBe(1);
});

it("keeps the step a revert reached when a later one fails before its first step", async () => {
  await failAfterRestore();
  docker.onCall = (args) => {
    if (args.includes("config") && args.includes("--images")) throw Error("compose failed");
  };
  await expect(revert()).resolves.toBe("unknown");
  expect(readProgress()).toMatchObject({ phase: "revert-release-services" });
  expect(readProgress().message).toMatch(/compose failed/);
  docker.onCall = undefined;
  expireBackup();
  await expect(revert()).resolves.toBe("reverted");
  expect(restoreCalls()).toHaveLength(1);
});

it("keeps no phase of the apply when a first revert is refused", async () => {
  docker.missing.add(imageOf(open.G0, "martin"));
  await expect(revert()).resolves.toBe("unknown");
  expect(readProgress()).toMatchObject({ phase: "started" });
  docker.missing.clear();
  await expect(revert()).resolves.toBe("reverted");
  expect(restoreCalls()).toHaveLength(1);
  expect(makeGenerationCurrentCalls()).toBe(1);
});

it("resumes a revert whose attempt and resolve were killed before their first record without restoring again", async () => {
  await failAfterRestore();
  nextAttempt(open, "revert");
  nextAttempt(open, "resolve");
  await expect(resolve()).resolves.toBe("reverted");
  expect(restoreCalls()).toHaveLength(1);
  expect(makeGenerationCurrentCalls()).toBe(1);
  expect(readProgress()).toMatchObject({ outcome: "reverted" });
});

it("resolves an interrupted revert from its restore step, restoring once", async () => {
  await pointerAtG0();
  interruptedRevert("revert-restore");
  docker.calls = [];
  await expect(resolve()).resolves.toBe("reverted");
  expect(restoreCalls()).toEqual([
    {
      backupId: BACKUP_ID,
      hostRevertUpdateId: open.update.updateId,
      serviceIds: ["postgis"],
      stopRunning: true,
      leaveStopped: true,
      storeLocked: true,
      resumingRevert: true,
    },
  ]);
  expect(makeGenerationCurrentCalls()).toBe(0);
  expect(docker.recreatedFrom(open.G0).filter((id) => ENGINES.includes(id))).toEqual([]);
  expect(coreServices.currentConfigurationGeneration(open.infraDir)).toBe(open.G0);
  const resolveAttempt = coreServices.newestReleaseAttempt(open.infraDir, open.update.updateId);
  expect(resolveAttempt?.mode).toBe("resolve");
  expect(readProgress()).toMatchObject({
    attemptId: resolveAttempt?.attemptId,
    outcome: "reverted",
  });
});

it("ends a revert or a resolve unknown when the attempt files cannot be read, keeping the revert's phase", async () => {
  interruptedRevert("soaking");
  // Whose `soaking` this is cannot be told without the attempt files.
  writeFileSync(
    join(
      coreServices.releaseUpdateDirectory(open.infraDir, open.update.updateId),
      "attempt-99.json",
    ),
    "{",
    { mode: 0o600 },
  );
  docker.calls = [];
  await expect(revert()).resolves.toBe("unknown");
  expect(readProgress()).toMatchObject({
    phase: "soaking",
    outcome: "unknown",
    message: UNREADABLE_ATTEMPTS,
  });
  await expect(resolve()).resolves.toBe("unknown");
  expect(readProgress()).toMatchObject({
    phase: "soaking",
    outcome: "unknown",
    message: UNREADABLE_ATTEMPTS,
  });
  expect(restoreCalls()).toEqual([]);
  expect(makeGenerationCurrentCalls()).toBe(0);
  expect(docker.recreatedFrom(open.G0)).toEqual([]);
});

it("resolves an interrupted revert after its restore with the backup expired, keeping its phase until a step records", async () => {
  await pointerAtG0();
  interruptedRevert("revert-restored");
  expireBackup();
  const steps = recordedPhases();
  await expect(resolve()).resolves.toBe("reverted");
  expect(steps()[0]).toBe("revert-release-services");
  expect(restoreCalls()).toEqual([]);
});

it("refuses a resolve of an interrupted revert without an effect when an image of G0 is missing", async () => {
  interruptedRevert("revert-restored");
  docker.missing.add(imageOf(open.G0, "martin"));
  await expect(resolve()).resolves.toBe("unknown");
  expect(readProgress()).toMatchObject({ phase: "revert-restored", outcome: "unknown" });
  expect(readProgress().message).toMatch(/images_missing.*martin/);
  expect(docker.recreates).toEqual([]);
  expect(docker.ups).toEqual([]);
  expect(restoreCalls()).toEqual([]);
});

it("moves the pointer back past the forward deadline, as a restoring effect", async () => {
  clock.t = T0 + 23 * HOUR;
  await expect(revert()).resolves.toBe("reverted");
  expect(makeGenerationCurrentCalls()).toBe(1);
});

it("measures the Docker filesystem through Docker's driver and refuses a restore that would fill it", async () => {
  docker.driver = "overlay2";
  writeBackup(open, { dumpBytes: 4e8 });
  vi.mocked(measureStorage).mockResolvedValueOnce(storage(1e9));
  await expect(revert()).resolves.toBe("unknown");
  expect(vi.mocked(measureStorage)).toHaveBeenLastCalledWith(
    instanceStorageRoots(open.infraDir, "overlay2"),
  );
  expect(readProgress().message).toMatch(/storage_low/);
  expect(makeGenerationCurrentCalls()).toBe(0);
  expect(restoreCalls()).toEqual([]);
});

it("refuses when the helper cannot measure the storage", async () => {
  vi.mocked(measureStorage).mockRejectedValueOnce(Error("statfs failed"));
  await expect(revert()).resolves.toBe("unknown");
  expect(readProgress().message).toMatch(/storage_low.*measurement_failed/);
  expect(restoreCalls()).toEqual([]);
});

it("records that the free-space check was skipped when Docker's filesystem is not measured", async () => {
  const record = vi.spyOn(ProgressWriter.prototype, "record");
  await expect(revert()).resolves.toBe("reverted");
  expect(vi.mocked(measureStorage)).toHaveBeenLastCalledWith(
    instanceStorageRoots(open.infraDir, null),
  );
  expect(record.mock.calls.map(([change]) => change.message)).toContain(
    "The Docker filesystem is not measured, so the free-space check before the restore was skipped",
  );
});

it("finishes a revert after its restore although the backup expired since", async () => {
  await pointerAtG0();
  interruptedRevert("revert-restored");
  expireBackup();
  await expect(revert()).resolves.toBe("reverted");
  expect(restoreCalls()).toEqual([]);
  expect(readProgress()).toMatchObject({ outcome: "reverted" });
});

it("starts at the step it is given", async () => {
  await pointerAtG0();
  const steps = recordedPhases();
  await expect(revert(undefined, 4)).resolves.toBe("reverted");
  expect(steps()).toEqual(["revert-release-services", "revert-start", "soaking"]);
  expect(restoreCalls()).toEqual([]);
  expect(makeGenerationCurrentCalls()).toBe(0);
});

const OTHER_UPDATE = "0b3c6d2e-4f5a-4b6c-8d7e-9f0a1b2c3d4e";

/**
 * A migration container as `compose run` labels it: created from the
 * generation's compose file in `infraDir` (this installation's by default,
 * the update's commit G1 by default), for `updateId` (this update's by
 * default; null is the installed CLI's, which names no update).
 */
function migrationContainer(
  name: string,
  input: {
    updateId?: string | null;
    revisionId?: string;
    infraDir?: string;
    running?: boolean;
  } = {},
): FakeContainer {
  const revisionId = input.revisionId ?? open.G1;
  const composeFile =
    input.infraDir === undefined
      ? composeFileOf(open.infraDir, revisionId)
      : join(
          input.infraDir,
          coreServices.CONFIGURATION_GENERATIONS,
          revisionId,
          coreServices.GENERATED_COMPOSE_FILE,
        );
  const updateId = input.updateId === undefined ? open.update.updateId : input.updateId;
  return {
    id: containerIdOf(name),
    serviceId: "api",
    image: imageIdOf("api-candidate"),
    running: input.running ?? true,
    labels: {
      "com.docker.compose.project": "openmapx",
      "com.docker.compose.service": "api",
      "com.docker.compose.oneoff": "True",
      "com.docker.compose.project.config_files": composeFile,
      "com.docker.compose.project.working_dir": dirname(composeFile),
      "org.openmapx.migration": "api",
      ...(updateId === null ? {} : { "org.openmapx.migration.update": updateId }),
    },
  };
}

const stopsOf = (container: FakeContainer) =>
  docker.stopCalls().filter((args) => args.includes(container.id));

it.each(["revert", "resolve"] as const)(
  "stops the update's own migration, left running by a killed attempt, before a %s moves the pointer or restores",
  async (mode) => {
    if (mode === "resolve") {
      await pointerAtG0();
      interruptedRevert("revert-restore");
    }
    const orphan = migrationContainer("orphan");
    docker.containers.push(orphan);
    const atStop: { pointer: number; restores: number }[] = [];
    docker.onCall = (args) => {
      if (args[0] === "stop" && args.includes(orphan.id))
        atStop.push({ pointer: makeGenerationCurrentCalls(), restores: restoreCalls().length });
    };
    await expect(mode === "revert" ? revert() : resolve()).resolves.toBe("reverted");
    expect(atStop).toEqual([{ pointer: 0, restores: 0 }]);
    expect(stopsOf(orphan)).toEqual([["stop", "-t", "60", orphan.id]]);
    expect(orphan.running).toBe(false);
    expect(restoreCalls()).toHaveLength(1);
  },
);

it.each<[string, () => Parameters<typeof migrationContainer>[1]]>([
  ["another update's", () => ({ updateId: OTHER_UPDATE })],
  ["the installed CLI's", () => ({ updateId: null })],
  ["another installation's", () => ({ infraDir: "/srv/other/infra/docker" })],
  ["a generation the update did not commit's", () => ({ revisionId: open.G0 })],
])("refuses without an effect while %s migration container runs", async (_, input) => {
  const foreign = migrationContainer("foreign", input());
  docker.containers.push(foreign);
  await expect(revert()).resolves.toBe("unknown");
  expect(readProgress()).toMatchObject({ phase: "started", outcome: "unknown" });
  expect(readProgress().message).toMatch(
    new RegExp(
      `migration container ${foreign.id.slice(0, 12)} runs but this update did not start it`,
    ),
  );
  expect(docker.stopCalls()).toEqual([]);
  expect(foreign.running).toBe(true);
  expect(makeGenerationCurrentCalls()).toBe(0);
  expect(restoreCalls()).toEqual([]);
  expect(docker.recreates).toEqual([]);
});

it("leaves a stopped migration container of anyone else alone", async () => {
  const other = migrationContainer("other", { updateId: OTHER_UPDATE, running: false });
  const cli = migrationContainer("cli", { updateId: null, running: false });
  docker.containers.push(other, cli);
  await expect(revert()).resolves.toBe("reverted");
  expect(docker.stopCalls().filter((args) => args.includes("-t"))).toEqual([]);
  expect(docker.containers).toEqual(expect.arrayContaining([other, cli]));
});

it("accepts the update's migration container removed once it stopped, as compose run --rm leaves it", async () => {
  const orphan = migrationContainer("orphan");
  docker.containers.push(orphan);
  let stopped = false;
  // Listed after the stop, then gone when Docker inspects it.
  docker.onCall = (args) => {
    if (args[0] === "stop" && args.includes(orphan.id)) stopped = true;
    if (stopped && args[0] === "container" && args[1] === "inspect" && args.includes(orphan.id))
      docker.containers = docker.containers.filter((container) => container !== orphan);
  };
  await expect(revert()).resolves.toBe("reverted");
  expect(stopsOf(orphan)).toHaveLength(1);
  expect(docker.containers).not.toContain(orphan);
});

it.each<[string, (orphan: FakeContainer) => (args: readonly string[]) => void, RegExp]>([
  [
    "it is still seen running after the stop",
    (orphan) => (args) => {
      if (args[0] === "container" && args[1] === "inspect") orphan.running = true;
    },
    /could not be proved stopped\./,
  ],
  [
    "the stop fails",
    (orphan) => (args) => {
      if (args[0] === "stop" && args.includes(orphan.id)) throw Error("permission denied");
    },
    /could not be proved stopped after docker stop failed: permission denied/,
  ],
])(
  "ends unknown before the pointer moves when the update's migration container cannot be proved stopped: %s",
  async (_, behaviour, reason) => {
    const orphan = migrationContainer("orphan");
    docker.containers.push(orphan);
    docker.onCall = behaviour(orphan);
    await expect(revert()).resolves.toBe("unknown");
    expect(readProgress()).toMatchObject({ phase: "started", outcome: "unknown" });
    expect(readProgress().message).toMatch(
      new RegExp(`migration container ${orphan.id.slice(0, 12)} `),
    );
    expect(readProgress().message).toMatch(reason);
    expect(stopsOf(orphan)).toHaveLength(1);
    expect(orphan.running).toBe(true);
    expect(makeGenerationCurrentCalls()).toBe(0);
    expect(restoreCalls()).toEqual([]);
  },
);

it("stops nothing when the revert is refused", async () => {
  const orphan = migrationContainer("orphan");
  docker.containers.push(orphan);
  docker.missing.add(imageOf(open.G0, "martin"));
  await expect(revert()).resolves.toBe("unknown");
  expect(readProgress().message).toMatch(/images_missing/);
  expect(docker.stopCalls()).toEqual([]);
  expect(orphan.running).toBe(true);
});

it("checks the lease just before it stops the update's migration, and stops nothing once the lease is lost", async () => {
  const orphan = migrationContainer("orphan");
  docker.containers.push(orphan);
  const events: string[] = [];
  docker.onCall = (args) => {
    if (args[0] === "stop") events.push("stop");
  };
  const lease = (restoring: () => void): AttemptLease => ({
    forward: () => {},
    restoring,
  });
  await expect(
    stopUpdateMigration({
      infraDir: open.infraDir,
      update: open.update,
      lease: lease(() => {
        throw Error("The release helper's lease no longer covers the services");
      }),
    }),
  ).rejects.toThrow(/no longer covers the services/);
  expect(events).toEqual([]);
  expect(orphan.running).toBe(true);
  await stopUpdateMigration({
    infraDir: open.infraDir,
    update: open.update,
    lease: lease(() => events.push("restoring")),
  });
  expect(events).toEqual(["restoring", "stop"]);
  expect(orphan.running).toBe(false);
});
