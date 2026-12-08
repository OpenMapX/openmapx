import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ReleaseProgress } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import type { StorageStatus, Unavailable } from "@openmapx/core/storage";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { readBackupManifest } from "../src/lib/backup-common";
import { ProgressWriter } from "../src/release-helper/progress";
import {
  generationImages,
  revertConfirmation,
  revertRefusal,
  runRevertMode,
} from "../src/release-helper/revert";
import { updateStatusPath } from "../src/release-helper/status-file";
import { clock, docker, testClock } from "./helpers/release-helper-docker";
import {
  BACKUP_ID,
  composeFileOf,
  createdBy,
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

const revert = (signal = new AbortController().signal) =>
  runRevertMode({
    rootDir: open.rootDir,
    attempt: nextAttempt(open, "revert"),
    update: open.update,
    signal,
    clock: testClock,
  });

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
      serviceIds: ["postgis"],
      stopRunning: true,
      leaveStopped: true,
      storeLocked: true,
    },
  ]);
  expect(docker.recreatedFrom(open.G0)).toEqual([
    "postgis",
    "martin",
    "ops-agent",
    "api",
    "web",
    "transitous-runner",
    "data-manager",
  ]);
  expect(docker.recreatedFrom(open.G0).slice(-5)).toEqual([
    "ops-agent",
    "api",
    "web",
    "transitous-runner",
    "data-manager",
  ]);
  // The client the restore stopped and no step recreated is started again.
  expect(docker.ups).toEqual([["martin"]]);
  expect(coreServices.currentConfigurationGeneration(open.infraDir)).toBe(open.G0);
  expect(readProgress()).toMatchObject({ outcome: "reverted", message: null });
  expect(JSON.parse(readFileSync(updateStatusPath(open.infraDir), "utf8"))).toMatchObject({
    state: "none",
    outcome: "reverted",
  });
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
  expect(readProgress().message).toMatch(/no_backup/);
  expect(makeGenerationCurrentCalls()).toBe(0);
  expect(docker.recreates).toEqual([]);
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
    "The database returns to 2026-12-01T04:23:00.000Z. Everything written after that is lost.",
  );
});

it("keeps the restore inside the backup store lock and releases it after", async () => {
  await revert();
  expect(existsSync(coreServices.backupStoreLockPath(open.infraDir))).toBe(false);
  expect(clock.t - T0).toBeGreaterThanOrEqual(60_000);
});
