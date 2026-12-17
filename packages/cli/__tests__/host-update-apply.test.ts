import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as control from "@openmapx/core/build-artifacts";
import {
  createControlRootOperationKey,
  type ExecutionRef,
  executionFingerprint,
  type ReleaseAttemptRecord,
  type ReleaseOutcome,
  type ReleasePlanAttempt,
  type ReleasePlanRecord,
  type ReleaseProgress,
  type ReleaseUpdateRecord,
} from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import type { StorageStatus } from "@openmapx/core/storage";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseProvenance } from "../../core/src/services/__fixtures__/release-provenance";
import { writeRecordedRepository } from "../../core/src/services/__tests__/__fixtures__/recorded-repository";
import { registerUpdateCommands } from "../src/commands/update";
import { controlAuditPath } from "../src/lib/control-audit";
import { takeOverDeadHostAttempt } from "../src/lib/host-attempt-takeover";
import { HostTargetsBusyError, withHostTargets } from "../src/lib/host-effect";
import {
  describeOpenUpdate,
  type HostReleaseAttemptDeps,
  runHostUpdateCommand,
} from "../src/lib/host-release-attempt";
import {
  type HostUpdateApplyDeps,
  publishUpdateRecords,
  runHostUpdateApply,
} from "../src/lib/host-update-apply";
import type { LauncherContext } from "../src/lib/launcher-reexec";
import { openUpdateRefusal } from "../src/lib/open-update-guard";
import {
  EXTENSION_COMPATIBILITY_UNKNOWN,
  extensionCompatibilityLines,
  releaseIncompatibilities,
} from "../src/lib/release-extension-compatibility";
import type { ObservedImage } from "../src/lib/release-image-platform";
import { copyFormatOneFixture } from "./helpers/backup-manifest";
import { commitGeneration, emptyInstance } from "./helpers/release-helper-instance";

vi.mock("execa", async (original) => ({
  ...(await original<typeof import("execa")>()),
  execa: vi.fn(async () => {
    throw Error("Unexpected external process");
  }),
}));

const SERVICES = ["api", "data-manager", "ops-agent", "postgis", "traefik", "web"];
const OCI = `sha256:${"d".repeat(64)}`;
const LAUNCHER_CONTAINER = "c".repeat(64);
const HEAD = releaseProvenance().databaseMigrationHead.when;

function manifest(id: string, digit: string, sourceSequence: number): services.ReleaseManifest {
  return {
    schemaVersion: 1,
    release: id,
    images: Object.fromEntries(
      services.RELEASE_IMAGE_NAMES.map((name) => [
        name,
        `ghcr.io/openmapx/${name}@sha256:${digit.repeat(64)}`,
      ]),
    ) as services.ReleaseManifest["images"],
    ...releaseProvenance(),
    sourceSequence,
  };
}
const running = manifest("running", "a", 1000);
const candidate = manifest("candidate", "b", 1001);
const digest = services.releaseManifestDigest(candidate);
const target = `sha256:${digest}`;
const imageId = (reference: string) =>
  `sha256:${services.manifestSha256(new TextEncoder().encode(reference))}`;

let root: string;
let infraDir: string;
let printed: string[];
let errors: string[];
let present: Set<string>;
/** How Docker describes an image on the host, where it differs from the release's image for this host. */
let observed: Map<string, Partial<ObservedImage>>;
let pulled: string[];
let backups: { name: string; labels: Record<string, string> }[];
let applied: {
  attempt: ReleaseAttemptRecord;
  update: ReleaseUpdateRecord;
  lease: ReturnType<ReturnType<typeof store>["get"]> | null;
}[];

async function commit(release: services.ReleaseManifest) {
  await services.commitConfigurationGeneration({
    infraDir,
    services: [],
    input: {
      domain: "maps.example.test",
      selectedRoots: [],
      serviceConfigs: [],
      serviceSecrets: [],
    },
    release,
  });
  return services.currentConfigurationGeneration(infraDir) as string;
}

/** What openmapx update check leaves when it found `release` on the channel `selector`. */
function check(release: services.ReleaseManifest, selector = "main", infra = infraDir) {
  services.cacheReleaseManifest(infra, release, {
    ociDigest: OCI,
    retain: [services.releaseManifestDigest(running)],
  });
  services.recordReleaseCheck(infra, {
    selector,
    manifestDigest: services.releaseManifestDigest(release),
    ociDigest: OCI,
    checkedAt: new Date().toISOString(),
  });
}

/** A promise settled from outside. */
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const fence = {
  prepare: vi.fn(async (_input: unknown) => {}),
  verify: vi.fn(async (_input: unknown) => {}),
  settle: vi.fn(async (_input: unknown) => {}),
};
beforeEach(async () => {
  for (const fn of Object.values(fence)) fn.mockReset();
  root = mkdtempSync(join(tmpdir(), "openmapx-host-apply-"));
  infraDir = join(root, "infra", "docker");
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(infraDir, { recursive: true });
  vi.stubEnv("OPENMAPX_ROOT_DIR", root);
  vi.stubEnv("OPENMAPX_RELEASE", "main");
  await commit(running);
  check(candidate);
  printed = [];
  errors = [];
  pulled = [];
  backups = [];
  applied = [];
  present = new Set(services.RELEASE_IMAGE_NAMES.map((name) => running.images[name]));
  observed = new Map();
  vi.spyOn(console, "error").mockImplementation((line: string) => {
    errors.push(String(line));
  });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const store = () =>
  control.openLeaseStore({ directory: control.leaseStoreDirectory(infraDir), purpose: "test" });
const updateIds = () => {
  try {
    return readdirSync(services.releaseUpdatesDirectory(infraDir)).filter((name) =>
      /^[0-9a-f-]{36}$/.test(name),
    );
  } catch {
    return [];
  }
};
const audit = () =>
  existsSync(controlAuditPath(infraDir))
    ? readFileSync(controlAuditPath(infraDir), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    : [];
const storage = (freeBytes = 900e9): StorageStatus => ({
  measuredAt: new Date().toISOString(),
  filesystems: [
    {
      id: "data",
      totalBytes: 1000e9,
      freeBytes,
      totalInodes: null,
      freeInodes: null,
      sharedWith: ["backups", "state", "docker"],
      level: "ok",
    },
  ],
});

/** A helper that ends with `outcome`, committing the candidate's generation when it is committed. */
function helperEnding(outcome: ReleaseOutcome): HostUpdateApplyDeps["runApply"] {
  return async ({ attempt, update }) => {
    const directory = services.releaseUpdateDirectory(infraDir, update.updateId);
    const progress = services.readReleaseProgress(infraDir, update.updateId);
    expect(progress).toMatchObject({
      attemptId: attempt.attemptId,
      phase: "verifying",
      outcome: null,
    });
    applied.push({ attempt, update, lease: store().get(attempt.leaseId) });
    const committedRevisionId = outcome === "committed" ? await commit(candidate) : null;
    services.writeReleaseRecordAtomically(join(directory, "progress.json"), {
      ...(progress as ReleaseProgress),
      outcome,
      phase: outcome === "committed" ? "soaking" : "replacing",
      committedRevisionId,
      failedService: outcome === "committed" ? null : "api",
      message: outcome === "committed" ? null : "api did not become healthy",
      updatedAt: new Date().toISOString(),
    } satisfies ReleaseProgress);
    return outcome;
  };
}

function deps(overrides: Partial<HostUpdateApplyDeps> = {}): Partial<HostUpdateApplyDeps> {
  return {
    fence,
    launcher: () => null,
    ownContainerId: async () => LAUNCHER_CONTAINER,
    imageIdOf: async (reference) => {
      if (!present.has(reference)) throw Error(`No such image: ${reference}`);
      return imageId(reference);
    },
    imageLabel: async () => "1",
    imageBytes: async (reference) => {
      if (!present.has(reference)) throw Error(`No such image: ${reference}`);
      return 1_000_000;
    },
    // The default selection: the transitous runner is not selected.
    appliedServiceIds: () => ["api", "data-manager", "ops-agent", "postgis", "traefik", "web"],
    imagePresent: async (reference) => present.has(reference),
    releasePlatform: async () => "linux/amd64",
    inspectImage: async (reference) =>
      present.has(reference)
        ? {
            id: imageId(reference),
            repoDigests: [reference],
            os: "linux",
            architecture: "amd64",
            variant: null,
            ...observed.get(reference),
          }
        : null,
    pullImage: async (reference) => {
      pulled.push(reference);
      present.add(reference);
    },
    pullReleaseImage: async (reference) => {
      pulled.push(reference);
      present.add(reference);
    },
    reexecInRelease: vi.fn(async () => 0),
    readFingerprint: async () => ({
      newestMigrationAt: HEAD,
      extensionMigrations: { count: 0, newestAppliedAt: null },
    }),
    storage: async () => storage(),
    plan: async ({ attempt }) => ({
      version: attempt.version,
      images: ["ghcr.io/example/engine@sha256:".concat("e".repeat(64))],
      recreate: ["api", "web"],
    }),
    createBackup: async ({ name, labels }) => {
      backups.push({ name, labels });
    },
    serviceIds: async () => SERVICES,
    runApply: helperEnding("committed"),
    applyLinks: vi.fn(async () => "Applied the new configuration's data links."),
    print: (line) => printed.push(line),
    ...overrides,
  };
}

const apply = (
  overrides: Partial<HostUpdateApplyDeps> = {},
  createBackup = true,
  signal = new AbortController().signal,
) =>
  runHostUpdateApply(
    {
      infraDir,
      releaseId: "candidate",
      manifestDigest: digest,
      createBackup,
      argv: ["update", "apply", "--release-id", "candidate", "--digest", digest],
      signal,
    },
    deps(overrides),
  );

/** Nothing of an update happened: no records, no lease, no backup. */
function expectNothingChanged() {
  expect(updateIds()).toEqual([]);
  expect(store().list()).toEqual([]);
  expect(applied).toEqual([]);
}

describe("update apply from the host", () => {
  it("closes data admission before planning and holds it through the backup and apply", async () => {
    const fixtures = deps();
    if (!fixtures.plan || !fixtures.createBackup) throw Error("Missing host update fixtures");
    const plan = vi.fn(fixtures.plan);
    const createBackup = vi.fn(fixtures.createBackup);
    const runApply = vi.fn(helperEnding("committed"));
    const from = services.currentConfigurationGeneration(infraDir);
    expect(await apply({ plan, createBackup, runApply })).toBe(0);
    const first = applied[0];
    if (!first) throw Error("The release helper did not run");
    const { update, lease } = first;
    expect(fence.prepare).toHaveBeenCalledExactlyOnceWith({
      rootDir: root,
      updateId: update.updateId,
      owner: lease?.owner,
      fromRevisionId: from,
      manifestDigest: update.to.manifestDigest,
    });
    expect(fence.prepare).toHaveBeenCalledBefore(plan);
    expect(plan).toHaveBeenCalledBefore(createBackup);
    expect(createBackup.mock.calls[0]?.[0]).toMatchObject({ hostUpdateId: update.updateId });
    expect(runApply).toHaveBeenCalledBefore(fence.settle);
    expect(fence.settle).toHaveBeenCalledExactlyOnceWith({
      rootDir: root,
      updateId: update.updateId,
      outcome: "applied",
    });
  });
  it("closes admission using this attempt's saved outcome when publishing status fails", async () => {
    expect(
      await apply({
        runApply: async (input) => {
          await helperEnding("committed")(input);
          throw Error("cannot publish status");
        },
      }),
    ).toBe(1);
    expect(fence.settle).toHaveBeenCalledExactlyOnceWith({
      rootDir: root,
      updateId: applied[0]?.update.updateId,
      outcome: "applied",
    });
    expect(store().list()).toEqual([]);
    expect(errors).toEqual([
      `cannot publish status. The update ${applied[0]?.update.updateId} recorded committed. Run openmapx update status, then openmapx data link.`,
    ]);
  });
  it("names update finish only to release the services when a committed apply fails and data admission stays closed", async () => {
    fence.settle.mockRejectedValueOnce(Error("database unavailable"));
    expect(
      await apply({
        runApply: async (input) => {
          await helperEnding("committed")(input);
          throw Error("cannot publish status");
        },
      }),
    ).toBe(1);
    expect(store().list()).toMatchObject([{ ownerKind: "release.apply" }]);
    // One way on: no control resolve beside update finish.
    expect(errors).toEqual([
      `cannot publish status. The update ${applied[0]?.update.updateId} recorded committed, but data jobs are still paused and this apply keeps the services. Run openmapx update status; once this launcher has stopped, restore database access and run openmapx update finish. It only releases the services of the closed update. Then run openmapx data link.`,
    ]);
  });
  it.each([
    [true, "openmapx update finish or openmapx update revert"],
    [false, "openmapx update finish"],
  ])(
    "names the ways on when an apply that left its update open fails (backup %s)",
    async (backup, exits) => {
      expect(
        await apply(
          {
            runApply: async (input) => {
              await helperEnding("partial")(input);
              throw Error("cannot publish status");
            },
          },
          backup,
        ),
      ).toBe(1);
      expect(store().list()).toEqual([]);
      expect(fence.settle).not.toHaveBeenCalled();
      expect(errors).toEqual([
        `cannot publish status. The update ${applied[0]?.update.updateId} recorded partial and is still open: run openmapx update status, then ${exits}.`,
      ]);
    },
  );

  it("rechecks the prepared fence just before publishing even without a backup", async () => {
    fence.verify.mockRejectedValueOnce(Error("fence withdrawn"));
    expect(await apply({}, false)).toBe(1);
    expectNothingChanged();
    expect(errors.join(" ")).toContain("fence withdrawn");
  });

  it("takes no backup or action while a data job is active", async () => {
    fence.prepare.mockRejectedValueOnce(Error("active data job"));
    expect(await apply()).toBe(1);
    expectNothingChanged();
    expect(backups).toEqual([]);
    expect(errors.join(" ")).toContain("active data job");
  });
  it("withdraws the data fence of a refused pre-update backup", async () => {
    expect(
      await apply({
        createBackup: async () => {
          throw Error("cannot dump");
        },
      }),
    ).toBe(1);
    expectNothingChanged();
    expect(fence.settle).toHaveBeenCalledExactlyOnceWith({
      ...(fence.prepare.mock.calls[0]?.[0] as object),
      outcome: "unused",
    });
  });
  it.each(["partial", "unknown", "rolled_back", "contained"] as const)(
    "keeps data jobs out until a closing outcome (%s)",
    async (outcome) => {
      expect(await apply({ runApply: helperEnding(outcome) }, false)).toBe(1);
      expect(fence.prepare).toHaveBeenCalledOnce();
      if (outcome === "partial" || outcome === "unknown")
        expect(fence.settle).not.toHaveBeenCalled();
      else
        expect(fence.settle).toHaveBeenCalledWith(
          expect.objectContaining({ outcome: "contained" }),
        );
    },
  );
  it("retains the closing apply lease when the database cannot reopen data admission", async () => {
    fence.settle.mockRejectedValueOnce(Error("database unavailable"));
    expect(await apply()).toBe(1);
    expect(store().list()).toMatchObject([{ ownerKind: "release.apply" }]);
    expect(errors.join(" ")).toContain("update finish");
    expect(services.openReleaseUpdate(infraDir)).toBeNull();
  });
  it("applies the checked release under a lease on every service, without the API", async () => {
    const api = vi.fn(async () => {
      throw Error("The administrative API was called");
    });
    vi.stubGlobal("fetch", api);
    const from = services.currentConfigurationGeneration(infraDir);
    expect(await apply()).toBe(0);
    expect(api).not.toHaveBeenCalled();
    vi.unstubAllGlobals();

    // Downloaded before anything was committed, the plan's images included.
    expect(pulled).toEqual([
      ...services.RELEASE_IMAGE_NAMES.map((name) => candidate.images[name]),
      `ghcr.io/example/engine@sha256:${"e".repeat(64)}`,
    ]);
    const [{ attempt, update, lease }] = applied as [(typeof applied)[number]];
    expect(backups).toEqual([
      {
        name: `pre-update-${update.updateId}`,
        labels: {
          "openmapx.purpose": "pre-update",
          "openmapx.job": update.updateId,
          "openmapx.targetRelease": "candidate",
          "openmapx.generation": from,
        },
      },
    ]);
    expect(update).toMatchObject({
      version: 1,
      apiJobId: null,
      maintenanceId: null,
      backupId: `pre-update-${update.updateId}`,
      from: {
        releaseId: "running",
        manifestDigest: `sha256:${services.releaseManifestDigest(running)}`,
        revisionId: from,
        agentImageId: imageId(running.images["ops-agent"]),
      },
      to: {
        releaseId: "candidate",
        manifestDigest: target,
        ociDigest: OCI,
        imagePrefix: "ghcr.io/openmapx",
        manifest: services.canonicalReleaseManifest(candidate),
        helperImageId: imageId(candidate.images["ops-agent"]),
      },
    });
    expect(attempt).toMatchObject({
      updateId: update.updateId,
      mode: "apply",
      leaseChild: null,
      launchedBy: "host-cli",
      launcherContainerId: null,
    });
    // The attempt ran under the host's root lease on every registered service.
    expect(lease).toMatchObject({
      leaseId: attempt.leaseId,
      ownerKind: "release.apply",
      targets: SERVICES,
      owner: { executor: "host-cli" },
    });
    expect(Date.parse(attempt.deadlineAt) - Date.now()).toBeGreaterThan(23 * 3_600_000);
    // The records are the ones every reader parses; the lease is settled and gone.
    expect(services.readReleaseUpdate(infraDir, update.updateId)).toEqual(update);
    expect(services.newestReleaseAttempt(infraDir, update.updateId)).toEqual(attempt);
    expect(services.openReleaseUpdate(infraDir)).toBeNull();
    expect(store().list()).toEqual([]);
    expect(audit()).toEqual([
      expect.objectContaining({
        action: "update.apply",
        updateId: update.updateId,
        from: "running",
        to: "candidate",
        backupId: `pre-update-${update.updateId}`,
      }),
      expect.objectContaining({
        action: "update.apply.ended",
        updateId: update.updateId,
        outcome: "committed",
      }),
    ]);
    expect(printed).toContain(EXTENSION_COMPATIBILITY_UNKNOWN);
    expect(printed).toContain("The update will recreate: api, web");
    expect(printed).toContain(`The update ${update.updateId} to candidate ended committed.`);
  });

  it("leaves a failed update without a pre-update backup open with finish as the way on", async () => {
    expect(await apply({ runApply: helperEnding("partial") }, false)).toBe(1);
    expect(printed.at(-1)).toBe(
      "The update is still open: run openmapx update status, then openmapx update finish.",
    );
  });

  it("takes no backup with --no-backup and says the update cannot be reverted", async () => {
    expect(await apply({}, false)).toBe(0);
    expect(backups).toEqual([]);
    expect(applied[0]?.update.backupId).toBeNull();
    expect(printed.join("\n")).toContain("This update cannot be reverted");
  });

  it.each([true, false])(
    "cannot start migrations while another backup holds the store (pre-update backup %s)",
    async (createBackup) => {
      mkdirSync(join(infraDir, "backups"), { recursive: true, mode: 0o700 });
      await services.withBackupStoreLock(infraDir, async () => {
        const code = await apply(
          {
            // Use the real store lock with a short contention deadline.
            backupStoreLock: (dir, run) => services.withBackupStoreLock(dir, run, undefined, 0),
          },
          createBackup,
        );
        expect(code, errors.join("\n")).toBe(1);
        expect(errors.join("\n")).toContain("backup-store");
        expectNothingChanged();
        expect(backups).toEqual([]);
        expect(fence.settle).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ outcome: "unused" }),
        );
      });
      expect(await apply({}, createBackup), errors.join("\n")).toBe(0);
      expect(applied).toHaveLength(1);
      expect(backups).toHaveLength(createBackup ? 1 : 0);
    },
  );

  it("releases the service leases and data fence when stopped waiting for a backup", async () => {
    const stop = new AbortController();
    const lock = services.withBackupStoreLock;
    mkdirSync(join(infraDir, "backups"), { recursive: true, mode: 0o700 });
    await lock(infraDir, async () => {
      vi.spyOn(services, "withBackupStoreLock").mockImplementationOnce((dir, run, signal) => {
        const waiting = lock(dir, run, signal, 500);
        stop.abort();
        return waiting;
      });
      expect(await apply({}, false, stop.signal)).toBe(1);
      expect(errors.join("\n")).toMatch(/abort/i);
      expectNothingChanged();
      expect(fence.settle).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ outcome: "unused" }),
      );
      expect(await services.recoverableLockHeld(services.backupStoreLockPath(infraDir))).toBe(true);
    });
  });

  it("leaves a failed update open with the ways on, and refuses the next apply", async () => {
    expect(await apply({ runApply: helperEnding("partial") })).toBe(1);
    const updateId = applied[0]?.update.updateId;
    expect(printed).toContain("Failed service: api: api did not become healthy");
    expect(printed.at(-1)).toBe(
      "The update is still open: run openmapx update status, then openmapx update finish or openmapx update revert.",
    );
    expect(store().list()).toEqual([]);
    expect(services.openReleaseUpdate(infraDir)?.update.updateId).toBe(updateId);

    applied = [];
    backups = [];
    expect(await apply()).toBe(1);
    expect(errors.at(-1)).toContain(`openmapx update apply is refused: update ${updateId}`);
    expect(backups).toEqual([]);
    expect(applied).toEqual([]);
  });

  it("names the recovery commands when the attempt fails without an outcome", async () => {
    const code = await apply({
      runApply: async () => {
        throw Error("Docker went away");
      },
    });
    expect(code).toBe(1);
    expect(errors.at(-1)).toMatch(
      /^Docker went away\. The update [0-9a-f-]{36} recorded no outcome and may be open: run openmapx update status, then openmapx update finish or openmapx update revert\.$/,
    );
    expect(store().list()).toEqual([]);
    expect(services.openReleaseUpdate(infraDir)?.reason).toBe("no-outcome");
    expect(fence.prepare).toHaveBeenCalledOnce();
    expect(fence.settle).not.toHaveBeenCalled();
    expect(audit().at(-1)).toMatchObject({
      action: "update.apply.ended",
      error: "Docker went away",
    });
  });

  it.each([
    [
      "a digest this host did not check",
      () => ({}),
      { manifestDigest: "f".repeat(64) },
      /is not a release this host checked.*Run openmapx update check/,
    ],
    [
      "an older release",
      () => check(manifest("older", "c", 999)),
      {
        releaseId: "older",
        manifestDigest: services.releaseManifestDigest(manifest("older", "c", 999)),
      },
      /is older than the running/,
    ],
    [
      "the running release",
      () => check(running),
      { releaseId: "running", manifestDigest: services.releaseManifestDigest(running) },
      /Release running is already running/,
    ],
  ])("refuses %s before any effect", async (_name, prepare, input, message) => {
    prepare();
    const code = await runHostUpdateApply(
      {
        infraDir,
        releaseId: "candidate",
        createBackup: true,
        argv: [],
        signal: new AbortController().signal,
        ...input,
      },
      deps(),
    );
    expect(code).toBe(1);
    expect(errors.at(-1)).toMatch(message);
    expect(pulled).toEqual([]);
    expect(backups).toEqual([]);
    expectNothingChanged();
  });

  it("refuses a database whose schema the release does not know, and one that does not answer", async () => {
    expect(
      await apply({
        readFingerprint: async () => ({
          newestMigrationAt: HEAD + 1,
          extensionMigrations: { count: 0, newestAppliedAt: null },
        }),
      }),
    ).toBe(1);
    expect(errors.at(-1)).toContain("does not know this database's schema");
    expect(
      await apply({
        readFingerprint: async () => {
          throw Error("postgis must be running");
        },
      }),
    ).toBe(1);
    expect(errors.at(-1)).toContain("Make sure PostgreSQL is running");
    expect(pulled).toEqual([]);
    expectNothingChanged();
  });

  it("refuses too little free space before it downloads anything", async () => {
    expect(await apply({ storage: async () => storage(1e9) })).toBe(1);
    expect(errors.at(-1)).toContain("too little free space");
    expect(
      await apply({
        storage: async () => storage(900e9),
        imageBytes: async () => 500e9,
      }),
    ).toBe(1);
    expect(errors.at(-1)).toContain("twice the size of the running release's images");
    expect(await apply({ storage: async () => ({ unavailable: "measurement_failed" }) })).toBe(1);
    expect(errors.at(-1)).toContain("free space could not be read");
    expect(pulled).toEqual([]);
    expectNothingChanged();
  });

  it("refuses a registry outage before the backup", async () => {
    const outage = async () => {
      throw Error("registry unavailable");
    };
    const code = await apply({ pullImage: outage, pullReleaseImage: outage });
    expect(code).toBe(1);
    expect(errors.at(-1)).toContain(
      "could not be pulled, so the update did not start: registry unavailable",
    );
    expect(backups).toEqual([]);
    expectNothingChanged();
  });

  it("refuses when the running release cannot read the update records", async () => {
    expect(await apply({ imageLabel: async () => "2" })).toBe(1);
    expect(errors.at(-1)).toContain("cannot be applied by build aaaaaaaaaaaa's updater");
    expectNothingChanged();
  });

  it("refuses a configuration that changed while the pre-update backup was taken, keeping the backup", async () => {
    const code = await apply({
      createBackup: async ({ name, labels }) => {
        backups.push({ name, labels });
        // Another host command commits a configuration meanwhile.
        await commit(running);
      },
    });
    expect(code).toBe(1);
    expect(errors.at(-1)).toMatch(
      /changed while the pre-update backup pre-update-[0-9a-f-]{36} was taken\. No update was started; the backup was kept\./,
    );
    expect(backups).toHaveLength(1);
    expectNothingChanged();
  });

  it("refuses a configuration that changed while the update was prepared, before its backup", async () => {
    const code = await apply({
      plan: async ({ attempt }) => {
        // Another host command commits a configuration meanwhile.
        await commit(running);
        return { version: attempt.version, images: [], recreate: [] };
      },
    });
    expect(code).toBe(1);
    expect(errors.at(-1)).toContain("changed while the update was prepared");
    expect(backups).toEqual([]);
    expectNothingChanged();
  });

  it("takes the pre-update backup under its lease on every service, holding the store until the open update names it", async () => {
    const lockPath = services.backupStoreLockPath(infraDir);
    const seen: Record<string, unknown> = {};
    const code = await apply({
      createBackup: async ({ name, labels }) => {
        backups.push({ name, labels });
        seen.leases = store()
          .list()
          .map((lease) => ({ kind: lease.ownerKind, targets: lease.targets }));
        seen.storeLocked = await services.recoverableLockHeld(lockPath);
        seen.updates = updateIds();
        // A restore needs a service the apply holds, so none runs between the backup and the update.
        seen.restore = await withHostTargets(
          { kind: "backup.restore", targets: ["postgis"] },
          async () => "restored",
        ).catch((error: unknown) => error);
      },
      runApply: async (input) => {
        // Published, the open update names the backup; the store is free again.
        seen.storeLockedDuringApply = await services.recoverableLockHeld(lockPath);
        seen.openBackup = services.openReleaseUpdate(infraDir)?.update.backupId;
        return helperEnding("committed")(input);
      },
    });
    expect(code).toBe(0);
    const updateId = applied[0]?.update.updateId;
    expect(seen).toEqual({
      leases: [{ kind: "release.apply", targets: SERVICES }],
      storeLocked: true,
      updates: [],
      restore: expect.any(HostTargetsBusyError),
      storeLockedDuringApply: false,
      openBackup: `pre-update-${updateId}`,
    });
    expect(store().list()).toEqual([]);
  });

  it("measures only the running images the configuration runs, so a pruned unselected image refuses nothing", async () => {
    present.delete(running.images["transitous-runner"]);
    const measured: string[] = [];
    const imageBytes = async (reference: string) => {
      measured.push(reference);
      if (!present.has(reference)) throw Error(`No such image: ${reference}`);
      return 1_000_000;
    };
    expect(await apply({ imageBytes })).toBe(0);
    expect(measured).toEqual(
      (["api", "web", "data-manager", "ops-agent"] as const).map((name) => running.images[name]),
    );
  });

  it("refuses when no running image the configuration runs is on the host, as Docker not answering", async () => {
    present = new Set<string>();
    expect(await apply()).toBe(1);
    expect(errors.at(-1)).toBe(
      "The update was refused: the size of the running release's images could not be read; try again.",
    );
    expectNothingChanged();
  });

  it("refuses when the size of a running image or the configuration's services cannot be read", async () => {
    expect(
      await apply({
        imageBytes: async () => {
          throw Error("Docker did not answer");
        },
      }),
    ).toBe(1);
    expect(errors.at(-1)).toContain("the size of the running release's images could not be read");
    expect(
      await apply({
        appliedServiceIds: () => {
          throw Error("Configuration revision changed");
        },
      }),
    ).toBe(1);
    expect(errors.at(-1)).toContain("the size of the running release's images could not be read");
    expect(pulled).toEqual([]);
    expectNothingChanged();
  });

  it("refuses while another operation holds a service, leaving that lease alone", async () => {
    const deadlineAt = Date.now() + 3_600_000;
    const owner: ExecutionRef = {
      executor: "host-cli",
      principal: "host-cli",
      executionId: randomUUID(),
      operationKey: createControlRootOperationKey({ notAfter: deadlineAt, nonce: randomBytes(16) }),
      operationFingerprint: "a".repeat(64),
      deadlineAt,
      fingerprint: executionFingerprint({
        kind: "services.restart",
        operationFingerprint: "a".repeat(64),
        deadlineAt,
      }),
    };
    await control
      .localLeaseBackend(store())
      .acquire({ owner, ownerKind: "services.restart", targets: ["api"] });
    expect(await apply()).toBe(1);
    expect(errors.at(-1)).toMatch(/api/);
    expect(updateIds()).toEqual([]);
    expect(applied).toEqual([]);
    // Refused before its lease: no backup was taken and the store is not locked.
    expect(backups).toEqual([]);
    expect(await services.recoverableLockHeld(services.backupStoreLockPath(infraDir))).toBe(false);
    expect(
      store()
        .list()
        .map((lease) => lease.ownerKind),
    ).toEqual(["services.restart"]);
  });

  it("applies the data links the committed configuration changed, and names them when they fail", async () => {
    const changed = (applyLinks: HostUpdateApplyDeps["applyLinks"]) =>
      apply({
        applyLinks,
        runApply: async (input) => {
          const outcome = await helperEnding("committed")(input);
          const revisionId = services.currentConfigurationGeneration(infraDir) as string;
          const plan = join(
            dirname(services.configurationGenerationComposeFile(infraDir, revisionId)),
            services.GENERATED_HARDLINK_PLAN_FILE,
          );
          chmodSync(plan, 0o600);
          writeFileSync(plan, JSON.stringify([{ source: "a", target: "b" }]));
          return outcome;
        },
      });
    const links = vi.fn(async () => "Applied the new configuration's data links.");
    expect(await changed(links)).toBe(0);
    expect(links).toHaveBeenCalledExactlyOnceWith(
      root,
      services.currentConfigurationGeneration(infraDir),
    );
    expect(printed.at(-1)).toBe("Applied the new configuration's data links.");

    // A second update from the committed configuration.
    const next = manifest("next", "9", 1002);
    check(next);
    const failing = vi.fn(async () => {
      throw Error("data-manager is not reachable.");
    });
    const code = await runHostUpdateApply(
      {
        infraDir,
        releaseId: "next",
        manifestDigest: services.releaseManifestDigest(next),
        createBackup: false,
        argv: [],
        signal: new AbortController().signal,
      },
      deps({
        applyLinks: failing,
        runApply: async ({ attempt, update }) => {
          applied.push({ attempt, update, lease: null });
          await commit(next);
          const revisionId = services.currentConfigurationGeneration(infraDir) as string;
          const plan = join(
            dirname(services.configurationGenerationComposeFile(infraDir, revisionId)),
            services.GENERATED_HARDLINK_PLAN_FILE,
          );
          chmodSync(plan, 0o600);
          writeFileSync(plan, JSON.stringify([{ source: "c", target: "d" }]));
          const progress = services.readReleaseProgress(
            infraDir,
            update.updateId,
          ) as ReleaseProgress;
          services.writeReleaseRecordAtomically(
            join(services.releaseUpdateDirectory(infraDir, update.updateId), "progress.json"),
            { ...progress, outcome: "committed", committedRevisionId: revisionId },
          );
          return "committed";
        },
      }),
    );
    // A committed update stays committed; the links are owed, with their command.
    expect(code).toBe(0);
    expect(printed.at(-1)).toBe(
      "The new configuration's data links were not applied: data-manager is not reachable. Run openmapx data link once data-manager answers.",
    );
  });

  it("refuses a release that the last check of the configured channel did not find", async () => {
    // The operator checked main, then switched the channel to stable.
    vi.stubEnv("OPENMAPX_RELEASE", "stable");
    expect(await apply()).toBe(1);
    expect(errors.at(-1)).toBe(
      `Release candidate with manifest digest ${digest} is not the release the last check of the configured channel stable found: no check of stable is recorded. Run openmapx update check and use the release ID and digest it prints. Nothing was changed.`,
    );
    // A later check of main found another release.
    vi.stubEnv("OPENMAPX_RELEASE", "main");
    const newer = manifest("newer", "7", 1003);
    check(newer);
    expect(await apply()).toBe(1);
    expect(errors.at(-1)).toContain(
      `is not the release the last check of the configured channel main found: it found manifest digest ${services.releaseManifestDigest(newer)}.`,
    );
    expect(pulled).toEqual([]);
    expectNothingChanged();

    // Checked on stable, it applies from stable.
    vi.stubEnv("OPENMAPX_RELEASE", "stable");
    check(candidate, "stable");
    expect(await apply()).toBe(0);
  });

  it("refuses under its lease once a check of the channel found another release, keeping the backup", async () => {
    const code = await apply({
      createBackup: async ({ name, labels }) => {
        backups.push({ name, labels });
        check(manifest("newer", "7", 1003));
      },
    });
    expect(code).toBe(1);
    expect(errors.at(-1)).toContain(
      "is not the release the last check of the configured channel main found",
    );
    expect(backups).toHaveLength(1);
    expectNothingChanged();
  });

  it.each([
    [
      "built for another platform",
      { architecture: "arm64", variant: "v8" },
      "it was built for linux/arm64/v8, not this host's linux/amd64",
    ],
    [
      "pulled from another repository",
      { repoDigests: [`registry.example.test/other/api@sha256:${"b".repeat(64)}`] },
      "Docker did not record it as pulled by that reference",
    ],
  ])(
    "pulls a cached candidate image %s again, and refuses it before the backup when the pull does not replace it",
    async (_name, as, reason) => {
      const api = candidate.images.api;
      present.add(api);
      observed.set(api, as);
      expect(await apply()).toBe(1);
      expect(errors.at(-1)).toBe(
        `The image ${api} is not the release's image for this host, so the update did not start: ${reason}. Nothing was changed.`,
      );
      expect(pulled).toContain(api);
      expect(backups).toEqual([]);
      expectNothingChanged();
    },
  );

  it("applies once the pull replaced a cached candidate image of another platform", async () => {
    const api = candidate.images.api;
    present.add(api);
    observed.set(api, { architecture: "arm64" });
    const code = await apply({
      pullReleaseImage: async (reference) => {
        pulled.push(reference);
        present.add(reference);
        observed.delete(reference);
      },
    });
    expect(code).toBe(0);
    expect(pulled).toContain(api);
  });

  it("refuses under its lease when a candidate image is no longer the host's, keeping the backup", async () => {
    const code = await apply({
      createBackup: async ({ name, labels }) => {
        backups.push({ name, labels });
        observed.set(candidate.images.web, { architecture: "arm64" });
      },
    });
    expect(code).toBe(1);
    expect(errors.at(-1)).toContain(
      `The image ${candidate.images.web} is not the release's image for this host`,
    );
    expect(backups).toHaveLength(1);
    expectNothingChanged();
  });

  it("plans under its lease and publishes the plan it validated with its records", async () => {
    const planDirectory = services.releasePlanDirectory(infraDir, target);
    const validated: ReleasePlanRecord = { version: 1, images: [], recreate: ["web"] };
    let leases: string[] = [];
    let seen: unknown;
    const code = await apply({
      plan: async () => {
        leases = store()
          .list()
          .map((lease) => lease.ownerKind);
        return validated;
      },
      runApply: async (input) => {
        // No plan is published under the shared manifest digest. A separate
        // preview cannot replace the update's own plan after admission.
        expect(existsSync(join(planDirectory, "plan.json"))).toBe(false);
        services.writeReleaseRecordAtomically(join(planDirectory, "plan.json"), {
          version: 1,
          images: [],
          recreate: ["api"],
        });
        seen = services.readReleaseRecord(
          join(services.releaseUpdateDirectory(infraDir, input.update.updateId), "plan.json"),
        );
        return helperEnding("committed")(input);
      },
    });
    expect(code).toBe(0);
    expect(leases).toEqual(["release.apply"]);
    expect(seen).toEqual(validated);
    // The helper ran in this process; no plan attempt was written for another.
    expect(existsSync(join(planDirectory, "attempt.json"))).toBe(false);
  });

  it("applies its own plan while a second apply of the same release plans meanwhile", async () => {
    const planned = (attempt: ReleasePlanAttempt, recreate: string[]): ReleasePlanRecord => ({
      version: attempt.version,
      images: [],
      recreate,
    });
    const firstPlanning = deferred();
    const firstApplying = deferred();
    const secondPlanning = deferred();
    const secondEnded = deferred();
    let seen: unknown;
    let secondPlanned = false;
    const first = apply({
      plan: async ({ attempt }) => {
        firstPlanning.resolve();
        return planned(attempt, ["api", "web"]);
      },
      createBackup: async ({ name, labels }) => {
        backups.push({ name, labels });
        // Until the second apply has reached its planner or ended.
        await Promise.race([secondPlanning.promise, secondEnded.promise]);
      },
      runApply: async (input) => {
        firstApplying.resolve();
        await secondEnded.promise;
        // What the release helper reads as the update's plan.
        seen = services.readReleaseRecord(
          join(services.releaseUpdateDirectory(infraDir, input.update.updateId), "plan.json"),
        );
        return helperEnding("committed")(input);
      },
    });
    await firstPlanning.promise;
    const second = apply({
      plan: async ({ attempt }) => {
        secondPlanned = true;
        secondPlanning.resolve();
        // A planner that stalls until the first apply runs.
        await firstApplying.promise;
        return planned(attempt, ["web"]);
      },
    }).finally(() => secondEnded.resolve());
    expect(await first).toBe(0);
    expect(await second).toBe(1);
    expect(seen).toEqual({ version: 1, images: [], recreate: ["api", "web"] });
    // The second apply was refused at the lease the first held, before it planned.
    expect(secondPlanned).toBe(false);
    expect(errors.at(-1)).toContain("release.apply");
    expect(updateIds()).toEqual([applied[0]?.update.updateId]);
  });
});

describe("update apply under the launcher", () => {
  const launcher = (release: string | null, image: string): LauncherContext => ({
    version: 1,
    image,
    release,
    rootDir: root,
    cwd: root,
    user: "1000:1000",
    dockerGid: 999,
    tty: false,
  });

  it("runs again in the candidate's release by its registry digest", async () => {
    const reexecInRelease = vi.fn(async () => 0);
    const code = await apply({
      launcher: () => launcher(null, running.images["ops-agent"]),
      reexecInRelease,
    });
    expect(code).toBe(0);
    expect(reexecInRelease).toHaveBeenCalledWith(
      OCI,
      ["update", "apply", "--release-id", "candidate", "--digest", digest],
      { manifestDigest: target, signal: expect.any(AbortSignal) },
    );
    // Only the candidate's agent, which the running release checks before it hands over.
    expect(pulled).toEqual([candidate.images["ops-agent"]]);
    expect(backups).toEqual([]);
    expectNothingChanged();
  });

  it("refuses too little free space before it pulls the candidate's agent to run again in its release", async () => {
    const pullReleaseImage = vi.fn(async () => {});
    const reexecInRelease = vi.fn(async () => 0);
    const code = await apply({
      launcher: () => launcher(null, running.images["ops-agent"]),
      storage: async () => storage(1e9),
      pullReleaseImage,
      reexecInRelease,
    });
    expect(code).toBe(1);
    expect(errors.at(-1)).toContain("too little free space");
    expect(pullReleaseImage).not.toHaveBeenCalled();
    expect(reexecInRelease).not.toHaveBeenCalled();
    expectNothingChanged();
  });

  it("refuses a candidate whose helper speaks no interface the running release knows, before it runs", async () => {
    const reexecInRelease = vi.fn(async () => 0);
    const code = await apply({
      launcher: () => launcher(null, running.images["ops-agent"]),
      imageLabel: async (reference) => (reference === candidate.images["ops-agent"] ? "7" : "1"),
      reexecInRelease,
    });
    expect(code).toBe(1);
    expect(errors.at(-1)).toContain("cannot be applied by build aaaaaaaaaaaa's updater");
    expect(reexecInRelease).not.toHaveBeenCalled();
  });

  it("refuses a cached candidate agent of another platform before it runs again in its release", async () => {
    const agent = candidate.images["ops-agent"];
    present.add(agent);
    observed.set(agent, { architecture: "arm64" });
    const reexecInRelease = vi.fn(async () => 0);
    const code = await apply({
      launcher: () => launcher(null, running.images["ops-agent"]),
      reexecInRelease,
    });
    expect(code).toBe(1);
    expect(errors.at(-1)).toBe(
      `The image ${agent} is not the release's image for this host, so the update did not start: it was built for linux/arm64, not this host's linux/amd64. Nothing was changed.`,
    );
    expect(reexecInRelease).not.toHaveBeenCalled();
    expectNothingChanged();
  });

  it("hands nothing over when stopped while it pulls the candidate's agent", async () => {
    const stop = new AbortController();
    const signals: AbortSignal[] = [];
    const platforms: string[] = [];
    const reexecInRelease = vi.fn(async () => 0);
    const code = await apply(
      {
        launcher: () => launcher(null, running.images["ops-agent"]),
        pullReleaseImage: async (reference, platform, signal) => {
          platforms.push(platform);
          signals.push(signal);
          present.add(reference);
          // SIGTERM arrives while Docker pulls.
          stop.abort();
        },
        reexecInRelease,
      },
      true,
      stop.signal,
    );
    expect(code).toBe(1);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toBe(stop.signal);
    expect(platforms).toEqual(["linux/amd64"]);
    expect(reexecInRelease).not.toHaveBeenCalled();
    expectNothingChanged();
  });

  it("passes its stop signal to the re-execution", async () => {
    const stop = new AbortController();
    const reexecInRelease = vi.fn<HostUpdateApplyDeps["reexecInRelease"]>(async () => 0);
    expect(
      await apply(
        { launcher: () => launcher(null, running.images["ops-agent"]), reexecInRelease },
        true,
        stop.signal,
      ),
    ).toBe(0);
    expect(reexecInRelease.mock.calls[0]?.[2]?.signal).toBe(stop.signal);
  });

  it("refuses a launcher that names another release", async () => {
    const code = await apply({
      launcher: () => launcher(`sha256:${"1".repeat(64)}`, running.images["ops-agent"]),
    });
    expect(code).toBe(1);
    expect(errors.at(-1)).toContain("nothing was re-executed");
    expectNothingChanged();
  });

  it("applies in the candidate's release and names its launcher container in the attempt", async () => {
    present.add(candidate.images["ops-agent"]);
    const code = await apply({ launcher: () => launcher(target, candidate.images["ops-agent"]) });
    expect(code).toBe(0);
    expect(applied[0]?.attempt.launcherContainerId).toBe(LAUNCHER_CONTAINER);
  });

  it("refuses a launcher image that is not the candidate's helper", async () => {
    present.add("ghcr.io/openmapx/ops-agent@sha256:".concat("5".repeat(64)));
    const code = await apply({
      launcher: () => launcher(target, `ghcr.io/openmapx/ops-agent@sha256:${"5".repeat(64)}`),
    });
    expect(code).toBe(1);
    expect(errors.at(-1)).toContain("not the candidate's operations-agent image");
    expectNothingChanged();
  });
});

describe("an interrupted host apply", () => {
  it("leaves a lease that update finish and revert take over once its launcher container is gone", async () => {
    const deadlineAt = Date.now() + 3_600_000;
    const owner: ExecutionRef = {
      executor: "host-cli",
      principal: "host-cli",
      executionId: randomUUID(),
      operationKey: createControlRootOperationKey({ notAfter: deadlineAt, nonce: randomBytes(16) }),
      operationFingerprint: "b".repeat(64),
      deadlineAt,
      fingerprint: executionFingerprint({
        kind: "release.apply",
        operationFingerprint: "b".repeat(64),
        deadlineAt,
      }),
    };
    // A killed apply's lease, as its attempt file names it.
    const lease = await control
      .agentStoreLeases(infraDir, "host-cli")
      .acquire({ owner, ownerKind: "release.apply", targets: SERVICES });
    const takeOver = (containerRunning: boolean) =>
      takeOverDeadHostAttempt({
        infraDir,
        leaseId: lease.leaseId,
        launcherContainerId: LAUNCHER_CONTAINER,
        containerRunning: async () => containerRunning,
        settlement: (identity) =>
          control.releaseLeaseSettlement(identity, {
            updateId: randomUUID(),
            attemptId: randomUUID(),
            outcome: "unknown",
          }),
      });
    await expect(takeOver(true)).rejects.toThrow(/still runs in launcher container/);
    expect(store().list()).toHaveLength(1);
    expect(await takeOver(false)).toEqual({ tookOver: true, operationKey: owner.operationKey });
    expect(store().list()).toEqual([]);
  });
});

describe("the update apply command", () => {
  it("takes no session, receipt or origin", async () => {
    for (const option of ["--session-file", "--receipt", "--resume", "--api-origin"]) {
      const program = new Command().exitOverride().configureOutput({ writeErr() {} });
      registerUpdateCommands(program);
      await expect(
        program.parseAsync(
          ["update", "apply", "--release-id", "candidate", "--digest", digest, option, "x"],
          { from: "user" },
        ),
      ).rejects.toThrow(/unknown option/i);
    }
  });
});

describe("the extensions a checked release cannot run", () => {
  it("is unknown for a build without protocol numbers and empty with nothing installed", () => {
    expect(releaseIncompatibilities(root, candidate)).toBeNull();
    expect(extensionCompatibilityLines(null)).toEqual([EXTENSION_COMPATIBILITY_UNKNOWN]);
    const named = {
      ...candidate,
      product: {
        version: "1.2.0",
        compatibility: {
          platforms: ["linux/amd64"],
          extensionProtocol: "1.0",
          webExtensionProtocol: "1.0",
        },
      },
    } as services.ReleaseManifest;
    expect(releaseIncompatibilities(root, named)).toEqual([]);
    expect(extensionCompatibilityLines([])).toEqual([]);
  });

  it("names the services of a repository the loader set aside, by their recorded manifests", () => {
    writeRecordedRepository(root, {
      extensionId: "example",
      services: [
        {
          id: "community-one",
          manifest: {
            id: "community-one",
            name: "community-one",
            version: "1.0.0",
            platform: "9.0",
            quality: "community",
            container: {
              image: "registry.example.test/one",
              tag: "1",
              digest: `sha256:${"a".repeat(64)}`,
              memory: "256m",
            },
          },
        },
      ],
    });
    // This release cannot run it, so it is not loaded.
    expect(services.loadRecordedCommunityState(root)).toMatchObject({
      services: [],
      incompatible: [{ extensionId: "example", serviceIds: ["community-one"] }],
    });
    const named = {
      ...candidate,
      product: {
        version: "1.2.0",
        compatibility: {
          platforms: ["linux/amd64"],
          extensionProtocol: "1.0",
          webExtensionProtocol: "1.0",
        },
      },
    } as services.ReleaseManifest;
    expect(releaseIncompatibilities(root, named)).toEqual([
      {
        extensionId: "example",
        kind: "service",
        id: "community-one",
        reason: "platform",
        required: "9.0",
      },
    ]);
  });

  it("names each extension once and each component it cannot run", () => {
    expect(
      extensionCompatibilityLines([
        { extensionId: "ext.a", kind: "service", id: "a-db", reason: "platform", required: "2.0" },
        {
          extensionId: "ext.a",
          kind: "integration",
          id: "a-search",
          reason: "webPlatform",
          required: "3.0",
        },
        {
          extensionId: null,
          kind: "integration",
          id: "local",
          reason: "platform",
          required: "9.0",
        },
      ]),
    ).toEqual([
      "After this update, OpenMapX will hold back 2 extensions that this release cannot run: ext.a, local. Update or remove them first, or continue and update them once compatible versions exist.",
      "ext.a service a-db needs platform 2.0",
      "ext.a integration a-search needs webPlatform 3.0",
      "local integration local needs platform 9.0",
    ]);
  });
});

describe("the first records of a host apply", () => {
  /** The records `update apply` publishes first, for an update from the running release. */
  function firstRecords(updateId = randomUUID()) {
    const attemptId = randomUUID();
    const update: ReleaseUpdateRecord = {
      version: 1,
      updateId,
      apiJobId: null,
      maintenanceId: null,
      from: {
        releaseId: "running",
        manifestDigest: `sha256:${services.releaseManifestDigest(running)}`,
        ociDigest: null,
        revisionId: services.currentConfigurationGeneration(infraDir) as string,
        agentImageId: imageId(running.images["ops-agent"]),
      },
      to: {
        releaseId: "candidate",
        manifestDigest: target,
        ociDigest: OCI,
        imagePrefix: "ghcr.io/openmapx",
        manifest: services.canonicalReleaseManifest(candidate),
        helperImageId: imageId(candidate.images["ops-agent"]),
      },
      backupId: null,
      createdAt: new Date().toISOString(),
    };
    const progress: ReleaseProgress = {
      version: 1,
      updateId,
      attemptId,
      phase: "verifying",
      outcome: null,
      fingerprintBefore: null,
      committedRevisionId: null,
      failedService: null,
      message: null,
      services: [],
      updatedAt: new Date().toISOString(),
    };
    const attempt: ReleaseAttemptRecord = {
      version: 1,
      updateId,
      attemptId,
      mode: "apply",
      leaseId: randomUUID(),
      leaseChild: null,
      deadlineAt: new Date(Date.now() + 86_400_000).toISOString(),
      launchedBy: "host-cli",
      launcherContainerId: LAUNCHER_CONTAINER,
    };
    const plan: ReleasePlanRecord = { version: 1, images: [], recreate: ["web"] };
    return { update, progress, attempt, plan };
  }
  /** What the update records directory holds besides the plans of the candidate. */
  const entries = () => {
    try {
      return readdirSync(services.releaseUpdatesDirectory(infraDir)).filter(
        (name) => name !== "plans",
      );
    } catch {
      return [];
    }
  };

  it.each([1, 2, 3, 4])(
    "publishes nothing a reader sees when writing record %i fails, as on a full disk",
    (failing) => {
      const records = firstRecords();
      let writes = 0;
      const write = (path: string, value: unknown) => {
        writes += 1;
        if (writes === failing)
          throw Object.assign(Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
        services.writeReleaseRecordAtomically(path, value);
      };
      const published = vi.fn();
      expect(() => publishUpdateRecords(infraDir, records, published, write)).toThrow("ENOSPC");
      expect(published).not.toHaveBeenCalled();
      // No update directory. What was staged, which no reader lists, stays for
      // the apply, which removes it once its lease is released.
      expect(entries()).toEqual(failing === 1 ? [] : [`.host-apply-${records.update.updateId}`]);
      expect(services.listReleaseUpdates(infraDir)).toEqual([]);
      expect(services.openReleaseUpdate(infraDir)).toBeNull();
      expect(openUpdateRefusal(infraDir, "update apply")).toBeNull();

      // Written again, all four appear together.
      publishUpdateRecords(infraDir, records, published);
      expect(published).toHaveBeenCalledTimes(1);
      expect(entries()).toEqual([records.update.updateId]);
      expect(
        services.readReleaseRecord(
          join(services.releaseUpdateDirectory(infraDir, records.update.updateId), "plan.json"),
        ),
      ).toEqual(records.plan);
      expect(services.readReleaseUpdate(infraDir, records.update.updateId)).toEqual(records.update);
      expect(services.newestReleaseAttempt(infraDir, records.update.updateId)).toEqual(
        records.attempt,
      );
      expect(services.readReleaseProgress(infraDir, records.update.updateId)).toEqual(
        records.progress,
      );
    },
  );

  it("leaves no update when the attempt record cannot be written, and releases its lease", async () => {
    // The attempt, recorded first under the lease, is refused (here by its
    // schema: a launcher container id no container has).
    present.add(candidate.images["ops-agent"]);
    const code = await apply({
      launcher: () => ({
        version: 1,
        image: candidate.images["ops-agent"],
        release: target,
        rootDir: root,
        cwd: root,
        user: "1000:1000",
        dockerGid: 999,
        tty: false,
      }),
      ownContainerId: async () => "C".repeat(64),
    });
    expect(code).toBe(1);
    expect(errors.at(-1)).toMatch(
      /^The update apply could not record its lease, so the update did not start: .+\. Nothing was changed\.$/s,
    );
    // Refused before it planned or took the pre-update backup.
    expect(backups).toEqual([]);
    expect(entries()).toEqual([]);
    expect(services.openReleaseUpdate(infraDir)).toBeNull();
    expect(openUpdateRefusal(infraDir, "update apply")).toBeNull();
    expectNothingChanged();
    expect(audit()).toEqual([]);
  });

  it("a lease no staged attempt names is left for control resolve, and the next apply then removes the staged records", async () => {
    // A staging directory without a readable attempt beside the apply's lease on
    // every service, as a kill between the lease and its record could leave.
    const records = firstRecords();
    const staging = join(
      services.releaseUpdatesDirectory(infraDir),
      `.host-apply-${records.update.updateId}`,
    );
    services.writeReleaseRecordAtomically(join(staging, "update.json"), records.update);
    services.writeReleaseRecordAtomically(join(staging, "progress.json"), records.progress);
    const deadlineAt = Date.now() + 3_600_000;
    const owner: ExecutionRef = {
      executor: "host-cli",
      principal: "host-cli",
      executionId: randomUUID(),
      operationKey: createControlRootOperationKey({ notAfter: deadlineAt, nonce: randomBytes(16) }),
      operationFingerprint: "c".repeat(64),
      deadlineAt,
      fingerprint: executionFingerprint({
        kind: "release.apply",
        operationFingerprint: "c".repeat(64),
        deadlineAt,
      }),
    };
    const lease = await control
      .agentStoreLeases(infraDir, "host-cli")
      .acquire({ owner, ownerKind: "release.apply", targets: SERVICES });

    expect(services.listReleaseUpdates(infraDir)).toEqual([]);
    expect(services.openReleaseUpdate(infraDir)).toBeNull();
    expect(openUpdateRefusal(infraDir, "update apply")).toBeNull();
    const finish = await runHostUpdateCommand(
      { infraDir, mode: "finish", yes: true, argv: [], signal: new AbortController().signal },
      {
        fence,
        launcher: () => null,
        runningHelperAttempts: async () => [],
        print: (line) => printed.push(line),
      },
    );
    expect(finish).toBe(1);
    expect(printed).toContain("No update is open.");

    // The next apply is refused busy, naming the lease, and takes no backup.
    expect(await apply()).toBe(1);
    expect(errors.at(-1)).toContain(owner.operationKey);
    expect(backups).toEqual([]);
    expect(existsSync(staging)).toBe(true);

    // Once an operator resolved the lease, the next apply removes the unpublished records.
    await store().update((leases) => {
      leases.splice(
        leases.findIndex((entry) => entry.leaseId === lease.leaseId),
        1,
      );
    });
    expect(await apply()).toBe(0);
    expect(existsSync(staging)).toBe(false);
    expect(printed).toContain(
      `Removed the unpublished records of an interrupted update apply (.host-apply-${records.update.updateId}).`,
    );
    expect(updateIds()).toEqual([applied[0]?.update.updateId]);
  });
});

describe("an update apply stopped before it published its update", () => {
  /** The launcher container of the apply that stops. */
  const STOPPED = "f".repeat(64);
  const candidateLauncher = (): LauncherContext => ({
    version: 1,
    image: candidate.images["ops-agent"],
    release: target,
    rootDir: root,
    cwd: root,
    user: "1000:1000",
    dockerGid: 999,
    tty: false,
  });
  /** The staging directories beside the update directories, with the attempt each records. */
  const staged = () => {
    const parent = services.releaseUpdatesDirectory(infraDir);
    if (!existsSync(parent)) return [];
    return readdirSync(parent)
      .filter((name) => name.startsWith(".host-apply-"))
      .map((name) => {
        const file = join(parent, name, "attempt-1.json");
        return { name, attempt: existsSync(file) ? services.readReleaseRecord(file) : null };
      });
  };
  type Lease = ReturnType<ReturnType<typeof store>["list"]>[number];

  /**
   * Starts an apply that stops for good at `step`, as one whose launcher
   * container was killed: in container STOPPED, or outside the launcher. At
   * the backup it first leaves a finished backup, the directory of an
   * unfinished one, or nothing. Its lease, and the update it prepared.
   */
  async function stoppedAt(
    step: "plan" | "backup",
    options: { outside?: boolean; backup?: "finished" | "unfinished" } = {},
  ): Promise<{ lease: Lease; key: string; updateId: string }> {
    const reached = deferred();
    const stop = () => {
      reached.resolve();
      return new Promise<never>(() => {});
    };
    if (!options.outside) present.add(candidate.images["ops-agent"]);
    void apply({
      ...(options.outside
        ? {}
        : { launcher: candidateLauncher, ownContainerId: async () => STOPPED }),
      // A killed launcher's store lock is reclaimed once its container stopped; this apply never ends.
      backupStoreLock: (_infraDir, run) => run(),
      ...(step === "plan"
        ? { plan: stop }
        : {
            createBackup: async ({ name }) => {
              const backupsRoot = join(infraDir, "backups");
              if (options.backup === "finished") copyFormatOneFixture(backupsRoot, name);
              else if (options.backup === "unfinished")
                mkdirSync(join(backupsRoot, name), { recursive: true, mode: 0o700 });
              return stop();
            },
          }),
    });
    await reached.promise;
    printed = [];
    const [lease] = store().list() as [Lease];
    return {
      lease,
      key: lease.owner.operationKey,
      updateId: staged()[0]?.name.slice(".host-apply-".length) as string,
    };
  }

  const status = (containerRunning: (id: string) => Promise<boolean>) =>
    describeOpenUpdate(infraDir, {
      runningHelperAttempts: async () => [],
      agentContainerExists: async () => true,
      containerRunning,
    });
  const command = (mode: "finish" | "revert", containerRunning: (id: string) => Promise<boolean>) =>
    runHostUpdateCommand(
      { infraDir, mode, yes: true, argv: ["update", mode], signal: new AbortController().signal },
      {
        fence,
        launcher: () => null,
        runningHelperAttempts: async () => [],
        containerRunning,
        print: (line) => printed.push(line),
      },
    );
  const tookOver = (key: string, updateId: string) =>
    `Took over the lease of the update apply ${key}, which stopped before it started update ${updateId}.`;
  /** A host lease of `kind` on `targets`, deadline in an hour. */
  async function hostLease(kind: string, targets: string[]) {
    const deadlineAt = Date.now() + 3_600_000;
    return control.agentStoreLeases(infraDir, "host-cli").acquire({
      owner: {
        executor: "host-cli",
        principal: "host-cli",
        executionId: randomUUID(),
        operationKey: createControlRootOperationKey({
          notAfter: deadlineAt,
          nonce: randomBytes(16),
        }),
        operationFingerprint: "d".repeat(64),
        deadlineAt,
        fingerprint: executionFingerprint({
          kind,
          operationFingerprint: "d".repeat(64),
          deadlineAt,
        }),
      },
      ownerKind: kind,
      targets,
    });
  }

  it("records the lease it holds in its staging directory before it plans, and publishes that attempt", async () => {
    present.add(candidate.images["ops-agent"]);
    type Seen = { staged: ReturnType<typeof staged>; leases: Lease[]; updates: string[] };
    let seen: Seen | undefined;
    const code = await apply({
      launcher: candidateLauncher,
      plan: async ({ attempt }) => {
        seen = { staged: staged(), leases: store().list(), updates: updateIds() };
        return { version: attempt.version, images: [], recreate: ["web"] };
      },
    });
    expect(code).toBe(0);
    const [{ attempt, update }] = applied as [(typeof applied)[number]];
    const { leases, ...during } = seen as unknown as Seen;
    expect(attempt).toMatchObject({
      mode: "apply",
      leaseId: leases[0]?.leaseId,
      dataFence: {
        fromRevisionId: update.from.revisionId,
        manifestDigest: update.to.manifestDigest,
      },
      deadlineAt: new Date(leases[0]?.owner.deadlineAt as number).toISOString(),
      leaseChild: null,
      launchedBy: "host-cli",
      launcherContainerId: LAUNCHER_CONTAINER,
    });
    // While it planned, its staging directory named its lease and no update existed.
    expect(during).toEqual({
      staged: [{ name: `.host-apply-${update.updateId}`, attempt }],
      updates: [],
    });
    // Published, the staging directory became the update's.
    expect(staged()).toEqual([]);
  });

  it("is named by update status, which changes nothing, while it prepares and once its launcher container stopped", async () => {
    const { lease, key, updateId } = await stoppedAt("backup", { backup: "finished" });
    await expect(status(async () => true)).resolves.toEqual([
      "No update is open.",
      `The update apply ${key} is preparing update ${updateId} in launcher container ${STOPPED}; it holds the services and has not started the update yet.`,
    ]);
    await expect(status(async () => false)).resolves.toEqual([
      "No update is open.",
      `The update apply ${key} stopped before it started update ${updateId}: its launcher container ${STOPPED} has stopped, but its lease still holds the services. Run openmapx update finish to release them. To start over, run openmapx update check and review the apply command it prints.`,
      `Its pre-update backup pre-update-${updateId} was kept.`,
    ]);
    await expect(
      status(async () => {
        throw Error("Docker did not answer");
      }),
    ).resolves.toEqual([
      "No update is open.",
      `The update apply ${key} holds the services and has not started update ${updateId}. Docker cannot say whether its launcher container ${STOPPED} still runs.`,
    ]);
    // No update was opened, and nothing was released or removed.
    expect(services.openReleaseUpdate(infraDir)).toBeNull();
    expect(openUpdateRefusal(infraDir, "update apply")).toBeNull();
    expect(store().get(lease.leaseId)?.state).toBe("held");
    expect(staged()).toHaveLength(1);
  });

  it.each(["finish", "revert"] as const)(
    "update %s takes over its lease once its launcher container stopped, keeping its pre-update backup",
    async (mode) => {
      const { key, updateId } = await stoppedAt("backup", { backup: "finished" });
      const containerRunning = vi.fn(async () => false);
      await expect(command(mode, containerRunning)).resolves.toBe(0);
      expect(fence.settle).toHaveBeenCalledWith({
        ...(fence.prepare.mock.calls[0]?.[0] as object),
        updateId,
        outcome: "unused",
      });
      expect(errors).toEqual([]);
      expect(containerRunning).toHaveBeenCalledWith(STOPPED);
      expect(printed).toEqual([
        tookOver(key, updateId),
        `Its pre-update backup pre-update-${updateId} was kept.`,
      ]);
      expect(store().list()).toEqual([]);
      expect(staged()).toEqual([]);
      expect(existsSync(join(infraDir, "backups", `pre-update-${updateId}`, "manifest.json"))).toBe(
        true,
      );
      expect(services.listReleaseUpdates(infraDir)).toEqual([]);
      // Taken over once: a repeat finds nothing to do.
      printed = [];
      await expect(command("finish", containerRunning)).resolves.toBe(1);
      expect(printed).toEqual(["No update is open."]);
    },
  );

  it("keeps the lease if the apply publishes before the launcher stops during recovery", async () => {
    present.add(candidate.images["ops-agent"]);
    const preparing = deferred();
    const publish = deferred();
    const published = deferred();
    void apply({
      launcher: candidateLauncher,
      ownContainerId: async () => STOPPED,
      backupStoreLock: (_dir, run) => run(),
      createBackup: async () => {
        preparing.resolve();
        await publish.promise;
      },
      runApply: async () => {
        published.resolve();
        return new Promise<never>(() => {});
      },
    });
    await preparing.promise;
    const lease = store().list()[0];
    const code = await command("finish", async () => {
      publish.resolve();
      await published.promise;
      return false;
    });
    expect(code).toBe(1);
    expect(errors.at(-1)).toContain("openmapx update status");
    expect(store().list()).toEqual([lease]);
    expect(services.openReleaseUpdate(infraDir)).not.toBeNull();
    expect(printed.join("\n")).not.toContain("Took over the lease");
  });

  it("never advises deleting a backup with an unreadable manifest", async () => {
    const { updateId } = await stoppedAt("backup", { backup: "unfinished" });
    const name = `pre-update-${updateId}`;
    const path = join(infraDir, "backups", name, "manifest.json");
    writeFileSync(path, "invalid manifest");
    await expect(command("finish", async () => false)).resolves.toBe(0);
    expect(printed.at(-1)).toContain("could not be verified");
    expect(printed.join("\n")).not.toContain("backup delete");
    expect(existsSync(path)).toBe(true);
  });

  it("names a pre-update backup it did not finish, and deletes no backup", async () => {
    const { updateId } = await stoppedAt("backup", { backup: "unfinished" });
    await expect(command("finish", async () => false)).resolves.toBe(0);
    const name = `pre-update-${updateId}`;
    expect(printed.at(-1)).toBe(
      `Its pre-update backup ${name} was not completed, so it cannot be restored; openmapx backup delete ${name} removes it.`,
    );
    expect(existsSync(join(infraDir, "backups", name))).toBe(true);
  });

  it("the next update apply takes over its lease once its launcher container stopped, then applies", async () => {
    const { key, updateId } = await stoppedAt("plan");
    const containerRunning = vi.fn(async () => false);
    const code = await apply({ launcher: candidateLauncher, containerRunning });
    expect(errors).toEqual([]);
    expect(code).toBe(0);
    expect(containerRunning).toHaveBeenCalledWith(STOPPED);
    expect(printed).toContain(tookOver(key, updateId));
    const [{ update }] = applied as [(typeof applied)[number]];
    expect(update.updateId).not.toBe(updateId);
    expect(updateIds()).toEqual([update.updateId]);
    expect(staged()).toEqual([]);
    expect(store().list()).toEqual([]);
  });

  it.each([
    [
      "still runs",
      async () => true,
      (key: string, updateId: string) =>
        `The update apply ${key} is still preparing update ${updateId} in launcher container ${STOPPED}. Wait for it to end, then run openmapx update status.`,
      (key: string) => key,
    ],
    [
      "cannot be checked",
      async (): Promise<boolean> => {
        throw Error(`Docker cannot say whether launcher container ${STOPPED} still runs.`);
      },
      () => `Docker cannot say whether launcher container ${STOPPED} still runs.`,
      () => `Docker cannot say whether launcher container ${STOPPED} still runs.`,
    ],
  ])(
    "leaves its lease and records while its launcher container %s",
    async (_case, containerRunning, finishRefusal, applyRefusal) => {
      const { lease, key, updateId } = await stoppedAt("plan");
      await expect(command("finish", containerRunning)).resolves.toBe(1);
      expect(errors).toEqual([finishRefusal(key, updateId)]);
      expect(printed).toEqual([]);
      expect(await apply({ launcher: candidateLauncher, containerRunning })).toBe(1);
      expect(errors.at(-1)).toContain(applyRefusal(key));
      expect(
        store()
          .list()
          .map((entry) => entry.leaseId),
      ).toEqual([lease.leaseId]);
      expect(staged()).toHaveLength(1);
      expect(updateIds()).toEqual([]);
    },
  );

  it("names control resolve for one started outside the launcher, and the next apply removes its records once it was resolved", async () => {
    const { lease, key, updateId } = await stoppedAt("plan", { outside: true });
    const containerRunning = vi.fn(async () => false);
    const outside = `The update apply ${key} holds the services and has not started update ${updateId}. It was started outside the launcher, so OpenMapX cannot check whether it still runs. When no other openmapx command runs on this host,`;
    await expect(status(containerRunning)).resolves.toEqual([
      "No update is open.",
      `${outside} end it with openmapx control resolve --op ${key} --as failed.`,
    ]);
    await expect(command("finish", containerRunning)).resolves.toBe(1);
    expect(errors).toEqual([
      `${outside} run openmapx control resolve --op ${key} --as failed, then run openmapx update check.`,
    ]);
    expect(containerRunning).not.toHaveBeenCalled();
    expect(store().get(lease.leaseId)?.state).toBe("held");

    // What control resolve does: the lease goes; the next apply removes the records.
    await store().update((leases) => {
      leases.splice(
        leases.findIndex((entry) => entry.leaseId === lease.leaseId),
        1,
      );
    });
    expect(await apply()).toBe(0);
    expect(printed).toContain(
      `Removed the unpublished records of an interrupted update apply (.host-apply-${updateId}).`,
    );
    expect(staged()).toEqual([]);
  });

  it("is taken over once when two update finish commands run together", async () => {
    await stoppedAt("plan");
    const codes = await Promise.all([
      command("finish", async () => false),
      command("finish", async () => false),
    ]);
    expect(errors).toEqual([]);
    expect(codes).toContain(0);
    expect(codes.every((code) => code === 0 || code === 1)).toBe(true);
    expect(store().list()).toEqual([]);
    expect(staged()).toEqual([]);
  });

  it.each([
    ["another operation's lease", "backup.restore", 0],
    ["a lease with another deadline", "release.apply", 1],
  ])("leaves a staged attempt naming %s, and that lease", async (_case, kind, deadlineShift) => {
    // On a service the next apply does not take, so it is not refused.
    const lease = await hostLease(kind, ["transitous-runner"]);
    const updateId = randomUUID();
    const staging = join(services.releaseUpdatesDirectory(infraDir), `.host-apply-${updateId}`);
    services.writeReleaseRecordAtomically(join(staging, "attempt-1.json"), {
      version: 1,
      updateId,
      attemptId: randomUUID(),
      mode: "apply",
      leaseId: lease.leaseId,
      leaseChild: null,
      deadlineAt: new Date(lease.owner.deadlineAt + deadlineShift).toISOString(),
      launchedBy: "host-cli",
      launcherContainerId: STOPPED,
    });
    const containerRunning = vi.fn(async () => false);
    await expect(status(containerRunning)).resolves.toEqual(["No update is open."]);
    await expect(command("finish", containerRunning)).resolves.toBe(1);
    expect(printed).toEqual(["No update is open."]);
    expect(await apply({ containerRunning }, false)).toBe(0);
    expect(containerRunning).not.toHaveBeenCalled();
    expect(existsSync(staging)).toBe(true);
    expect(
      store()
        .list()
        .map((entry) => entry.leaseId),
    ).toEqual([lease.leaseId]);
  });

  it("removes its own staging directory once its lease is released when refused under it", async () => {
    const code = await apply({
      plan: async () => {
        throw Error("The candidate cannot plan");
      },
    });
    expect(code).toBe(1);
    expect(errors.at(-1)).toBe(
      "The release helper could not plan the update: The candidate cannot plan. Nothing was changed.",
    );
    expect(staged()).toEqual([]);
    expect(store().list()).toEqual([]);
  });
});

describe("finishing an update the host applied", () => {
  /** Makes the data links of the generation `revisionId` differ from every other's. */
  function changeLinks(revisionId: string, source: string) {
    const plan = join(
      dirname(services.configurationGenerationComposeFile(infraDir, revisionId)),
      services.GENERATED_HARDLINK_PLAN_FILE,
    );
    chmodSync(plan, 0o600);
    writeFileSync(plan, JSON.stringify([{ source, target: "b" }]));
  }
  function recordOutcome(
    updateId: string,
    attemptId: string,
    outcome: ReleaseOutcome,
    committedRevisionId: string | null,
  ) {
    const progress = services.readReleaseProgress(infraDir, updateId);
    services.writeReleaseRecordAtomically(
      join(services.releaseUpdateDirectory(infraDir, updateId), "progress.json"),
      {
        version: 1,
        services: [],
        fingerprintBefore: null,
        ...progress,
        updateId,
        attemptId,
        outcome,
        phase: outcome === "committed" ? "soaking" : "replacing",
        committedRevisionId,
        failedService: outcome === "committed" ? null : "api",
        message: outcome === "committed" ? null : "api did not become healthy",
        updatedAt: new Date().toISOString(),
      } satisfies ReleaseProgress,
    );
  }

  it("applies the data links of a partial apply's committed configuration under the finish's lease", async () => {
    const applyLinks = vi.fn(async () => "Applied the new configuration's data links.");
    // The apply commits the candidate's configuration, with other links, and ends partial.
    const code = await apply({
      applyLinks,
      runApply: async ({ attempt, update }) => {
        applied.push({ attempt, update, lease: null });
        const revisionId = await commit(candidate);
        changeLinks(revisionId, "a");
        recordOutcome(update.updateId, attempt.attemptId, "partial", revisionId);
        return "partial";
      },
    });
    expect(code).toBe(1);
    expect(applyLinks).not.toHaveBeenCalled();
    const updateId = applied[0]?.update.updateId as string;
    expect(services.openReleaseUpdate(infraDir)?.reason).toBe("partial");

    let held: string[] = [];
    applyLinks.mockImplementation(async () => {
      held = store()
        .list()
        .map((lease) => lease.ownerKind);
      return "Applied the new configuration's data links.";
    });
    const finishDeps: Partial<HostReleaseAttemptDeps> = {
      fence,
      launcher: () => null,
      runningHelperAttempts: async () => [],
      agentContainerExists: async () => true,
      agentContainerRunning: async () => true,
      startAgent: vi.fn(async () => 0),
      serviceIds: async () => SERVICES,
      generationImages: async () => [],
      imagePresent: async () => true,
      maintenanceRelease: () => undefined,
      runMode: async (mode, { attempt }) => {
        expect(mode).toBe("finish");
        recordOutcome(
          updateId,
          attempt.attemptId,
          "committed",
          services.currentConfigurationGeneration(infraDir),
        );
        return "committed";
      },
      applyLinks,
      print: (line) => printed.push(line),
    };
    expect(
      await runHostUpdateCommand(
        { infraDir, mode: "finish", yes: true, argv: [], signal: new AbortController().signal },
        finishDeps,
      ),
    ).toBe(0);
    expect(errors).toEqual([]);
    expect(applyLinks).toHaveBeenCalledExactlyOnceWith(
      root,
      services.currentConfigurationGeneration(infraDir),
    );
    expect(held).toEqual(["release.finish"]);
    expect(fence.verify).toHaveBeenCalledBefore(applyLinks);
    expect(fence.settle).toHaveBeenCalledExactlyOnceWith({
      rootDir: root,
      updateId,
      outcome: "applied",
    });
    expect(applyLinks).toHaveBeenCalledBefore(fence.settle);
    expect(printed).toContain("Applied the new configuration's data links.");
    expect(services.openReleaseUpdate(infraDir)).toBeNull();
    expect(store().list()).toEqual([]);
  });
});

describe("the default measurement of the running images", () => {
  it("reads the services of a real applied configuration and leaves an unselected pruned image out", async () => {
    const instance = emptyInstance();
    try {
      vi.stubEnv("OPENMAPX_ROOT_DIR", instance);
      const instanceInfra = join(instance, "infra", "docker");
      // A configuration without the data manager, so without its transit runner.
      const revisionId = await commitGeneration(instance, running, [
        "traefik",
        "api",
        "web",
        "postgis",
      ]);
      check(candidate, "main", instanceInfra);
      const selected = services.readAppliedComposeServiceIds(instanceInfra, revisionId);
      expect(selected).not.toContain("transitous-runner");
      present.delete(running.images["transitous-runner"]);
      const measured: string[] = [];
      const overrides = deps({
        imageBytes: async (reference) => {
          measured.push(reference);
          if (!present.has(reference)) throw Error(`No such image: ${reference}`);
          return 1_000_000;
        },
        // Stops the apply once the space was checked.
        pullReleaseImage: async () => {
          throw Error("registry unavailable");
        },
      });
      // The default reader of the applied configuration's services.
      delete overrides.appliedServiceIds;
      const code = await runHostUpdateApply(
        {
          infraDir: instanceInfra,
          releaseId: "candidate",
          manifestDigest: digest,
          createBackup: true,
          argv: [],
          signal: new AbortController().signal,
        },
        overrides,
      );
      expect(code).toBe(1);
      expect(errors.at(-1)).toContain("could not be pulled, so the update did not start");
      const expected = Object.entries(services.releaseServiceImages(running))
        .filter(([id]) => selected.includes(id))
        .map(([, reference]) => reference);
      expect(expected.length).toBeGreaterThan(0);
      expect(measured).toEqual(expected);
      expect(backups).toEqual([]);
    } finally {
      rmSync(instance, { recursive: true, force: true });
    }
  });
});
