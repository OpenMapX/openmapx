import { readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type LeaseStore,
  leaseRules,
  leaseStoreDirectory,
  openLeaseStore,
  releaseLeaseTree,
  rootLeaseId,
} from "@openmapx/core/build-artifacts";
import {
  type ExecutionRef,
  type ReleaseAttemptRecord,
  type ReleaseUpdateRecord,
  releasePlanRecordSchema,
} from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runApplyMode } from "../src/release-helper/apply";
import { HELPER_FORWARD_MARGIN_MS } from "../src/release-helper/attempt";
import { renderCandidate } from "../src/release-helper/render";
import {
  clock,
  containerIdOf,
  docker,
  serviceContainer,
  testClock,
} from "./helpers/release-helper-docker";
import {
  candidateOf,
  commitGeneration,
  editService,
  emptyInstance,
  imageIdOf,
  releaseWith,
} from "./helpers/release-helper-instance";

vi.mock("execa", async (original) => ({
  ...(await original<typeof import("execa")>()),
  execa: vi.fn((await import("./helpers/release-helper-docker")).fakeExeca),
}));

const U = "3d0f7c2e-5b8a-4e1f-9c6d-2a7b8e9f0a1b";
const A = "8a2b4c6d-1e3f-4a5b-8c7d-9e0f1a2b3c4d";
const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;
const childDeadline = T0 + 24 * HOUR;
const roots: string[] = [];
const current = releaseWith();
const next = releaseWith(
  Object.fromEntries(
    coreServices.RELEASE_IMAGE_NAMES.map((name) => [
      name,
      `ghcr.io/openmapx/${name}@sha256:${"7".repeat(64)}`,
    ]),
  ),
  "v1.0.2",
);
const candidate = candidateOf(next);
const head = next.databaseMigrationHead;
const atHead: coreServices.DatabaseFingerprint = {
  newestMigrationAt: head.when,
  extensionMigrations: { count: 0, newestAppliedAt: null },
};
const behind: coreServices.DatabaseFingerprint = {
  ...atHead,
  newestMigrationAt: head.when - 86_400_000,
};
const apiContainerOfG0 = containerIdOf("api");
const planImages = coreServices.RELEASE_IMAGE_NAMES.map((name) => next.images[name]);

let rootDir: string;
let infraDir: string;
let G0: string;
let store: LeaseStore;
let leaseId: string;
let attempt: ReleaseAttemptRecord;
let update: ReleaseUpdateRecord;

function owner(executor: "ops-agent" | "host-cli"): ExecutionRef {
  return {
    executor,
    principal: executor === "ops-agent" ? "api" : "host-cli",
    executionId: executor === "ops-agent" ? `job1_${"a".repeat(32)}` : U,
    operationKey: `opk1_${"b".repeat(32)}`,
    operationFingerprint: "a".repeat(64),
    fingerprint: "b".repeat(64),
    deadlineAt: T0 + 26 * HOUR,
  };
}

/** The agent's root, its release-handoff step and this attempt's helper child, as a launcher records them. */
async function recordLease(launchedBy: "ops-agent" | "host-cli"): Promise<void> {
  const rootOwner = owner(launchedBy);
  const targets = ["api", "data-manager", "ops-agent", "transitous-runner", "web"];
  leaseId = rootLeaseId(rootOwner);
  await store.update((leases) => {
    leaseRules.acquire(leases, { owner: rootOwner, ownerKind: "release.finish", targets }, T0);
    if (launchedBy === "host-cli") return;
    const tree = releaseLeaseTree({
      root: { owner: rootOwner, ownerKind: "release.finish", targets },
      step: null,
      attempt: { updateId: U, attemptId: A, mode: "apply", number: 1 },
      childDeadlineAt: childDeadline,
    });
    leaseRules.delegate(leases, { leaseId, child: tree.step }, T0);
    leaseRules.delegate(leases, { leaseId, child: tree.helper }, T0);
  });
  attempt = {
    version: 1,
    updateId: U,
    attemptId: A,
    mode: "apply",
    leaseId,
    leaseChild: launchedBy === "ops-agent" ? A : null,
    deadlineAt: new Date(childDeadline).toISOString(),
    launchedBy,
    launcherContainerId: launchedBy === "host-cli" ? "c".repeat(64) : null,
  };
}

beforeEach(async () => {
  docker.reset();
  clock.t = T0;
  rootDir = emptyInstance();
  roots.push(rootDir);
  infraDir = join(rootDir, "infra", "docker");
  G0 = await commitGeneration(rootDir, current);
  const g0File = coreServices.configurationGenerationComposeFile(infraDir, G0);
  docker.containers = coreServices.RELEASE_PINNED_SERVICE_IDS.map((id) =>
    serviceContainer(id, g0File),
  );
  docker.database = atHead;
  coreServices.writeReleaseRecordAtomically(
    join(coreServices.releasePlanDirectory(infraDir, candidate.manifestDigest), "plan.json"),
    releasePlanRecordSchema.parse({
      version: 1,
      images: planImages,
      recreate: coreServices.selfUpdateServiceOrder([...coreServices.RELEASE_PINNED_SERVICE_IDS]),
    }),
  );
  store = openLeaseStore({ directory: leaseStoreDirectory(infraDir), purpose: "test" });
  await recordLease("ops-agent");
  update = {
    version: 1,
    updateId: U,
    apiJobId: null,
    maintenanceId: null,
    from: {
      releaseId: current.release,
      manifestDigest: `sha256:${coreServices.releaseManifestDigest(current)}`,
      ociDigest: null,
      revisionId: G0,
      agentImageId: imageIdOf(current.images["ops-agent"]),
    },
    to: candidate,
    backupId: null,
    createdAt: new Date(T0).toISOString(),
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface ApplyOptions {
  migrationExit?: number;
  migrates?: boolean;
  migrationResult?: "unknown";
  migrationRunning?: boolean;
  after?: coreServices.DatabaseFingerprint;
  onMigrationStart?: () => void | Promise<void>;
  onMigrationEnd?: () => void;
}

function runApply(options: ApplyOptions = {}) {
  const migrating =
    options.migrationExit !== undefined ||
    options.migrates ||
    options.migrationResult ||
    options.migrationRunning;
  if (migrating) {
    docker.database = behind;
    docker.migration = {
      exit: options.migrationRunning
        ? "hang"
        : options.migrates
          ? 0
          : options.migrationResult === "unknown"
            ? 1
            : (options.migrationExit ?? 0),
      after:
        options.after ??
        (options.migrates
          ? atHead
          : options.migrationResult === "unknown"
            ? { ...behind, newestMigrationAt: head.when + 1 }
            : behind),
      onStart: options.onMigrationStart,
      onEnd: options.onMigrationEnd,
    };
  }
  return runApplyMode({
    rootDir,
    attempt,
    update,
    signal: new AbortController().signal,
    clock: testClock,
  });
}

const currentGeneration = () => coreServices.currentConfigurationGeneration(infraDir);
const generationIds = () =>
  readdirSync(join(infraDir, coreServices.CONFIGURATION_GENERATIONS)).filter((name) =>
    name.startsWith("cfg1_"),
  );
const statusFile = () => join(infraDir, "state", "web", "update-status.json");
const readUpdateStatus = () => JSON.parse(readFileSync(statusFile(), "utf8"));
const readProgress = () =>
  JSON.parse(
    readFileSync(join(coreServices.releaseUpdateDirectory(infraDir, U), "progress.json"), "utf8"),
  );
const leaseChild = () =>
  store.get(leaseId)?.children.find((child) => child.key === A) as
    | Record<string, unknown>
    | undefined;
const committedGeneration = () => generationIds().find((id) => id !== G0);

it("G1 committed by the helper records an image id for every enabled service", async () => {
  const g1 = await renderCandidate({
    rootDir,
    update: { to: candidate },
    commit: true,
    expectedCurrentRevisionId: G0,
  });
  expect(Object.keys(coreServices.readGenerationImageIds(infraDir, g1.revisionId)).sort()).toEqual(
    [...g1.enabledServiceIds].sort(),
  );
  expect(currentGeneration()).toBe(g1.revisionId);
});

it("a committing render refuses when another generation became current", async () => {
  const G2 = await commitGeneration(rootDir, current);
  await expect(
    renderCandidate({
      rootDir,
      update: { to: candidate },
      commit: true,
      expectedCurrentRevisionId: G0,
    }),
  ).rejects.toThrow();
  expect(currentGeneration()).toBe(G2);
});

it("ends contained without overwriting a generation committed while it rendered", async () => {
  const G2 = await commitGeneration(rootDir, current);
  await coreServices.makeGenerationCurrent(infraDir, G0);
  let fingerprintRead = false;
  docker.onCall = (args) => {
    if (args.includes("exec")) fingerprintRead = true;
    else if (fingerprintRead && args[0] === "image" && currentGeneration() === G0) {
      const pointer = join(infraDir, coreServices.CONFIGURATION_DIRECTORY, "current");
      symlinkSync(`generations/${G2}`, `${pointer}.swap`);
      renameSync(`${pointer}.swap`, pointer);
    }
  };
  await expect(runApply()).resolves.toBe("contained");
  expect(currentGeneration()).toBe(G2);
  expect(readProgress()).toMatchObject({ outcome: "contained", committedRevisionId: null });
});

it("writes committedRevisionId to progress before the migration's first Docker call", async () => {
  let atFirstMigrationCall: Record<string, unknown> | undefined;
  let statusDuringUpdate: Record<string, unknown> | undefined;
  docker.onCall = (args) => {
    if (!atFirstMigrationCall && args.includes("label=org.openmapx.migration=api")) {
      atFirstMigrationCall = readProgress();
      statusDuringUpdate = readUpdateStatus();
    }
  };
  await runApply({ migrationExit: 1 });
  const G1 = committedGeneration();
  expect(G1).toBeDefined();
  expect(atFirstMigrationCall).toMatchObject({ committedRevisionId: G1, phase: "committed" });
  expect(statusDuringUpdate).toMatchObject({
    state: "updating",
    fromRelease: current.release,
    toRelease: next.release,
    outcome: null,
  });
});

it("ends contained with G0 current and the API started again when the migration fails", async () => {
  await expect(runApply({ migrationExit: 1 })).resolves.toBe("contained");
  expect(currentGeneration()).toBe(G0);
  expect(docker.started()).toContain(apiContainerOfG0);
  expect(readUpdateStatus()).toMatchObject({ state: "none", outcome: "contained" });
  expect(Object.keys(readUpdateStatus()).sort()).toEqual(
    ["version", "state", "fromRelease", "toRelease", "outcome", "updatedAt"].sort(),
  );
  expect(statSync(statusFile()).mode & 0o777).toBe(0o644);
  expect(readProgress()).toMatchObject({ outcome: "contained", fingerprintBefore: behind });
});

it("records each service's final observation before the outcome", async () => {
  const web = docker.containers.find((container) => container.serviceId === "web");
  if (web) web.health = "healthy";
  docker.containers = docker.containers.filter(
    (container) => container.serviceId !== "data-manager",
  );
  await expect(runApply({ migrationExit: 1 })).resolves.toBe("contained");
  const services = readProgress().services as Record<string, unknown>[];
  const byId = (id: string) => services.find((service) => service.id === id);
  expect(byId("web")).toEqual({
    id: "web",
    phase: "observed",
    imageId: imageIdOf("web"),
    containerId: containerIdOf("web"),
    generation: G0,
    state: "running",
    health: "healthy",
  });
  expect(byId("api")).toMatchObject({
    phase: "stopped",
    containerId: apiContainerOfG0,
    generation: G0,
    state: "running",
    health: null,
  });
  expect(byId("data-manager")).toMatchObject({
    imageId: null,
    containerId: null,
    generation: null,
    state: null,
    health: null,
  });
});

it("writes the status directory 0755 and the status file 0644 under a restrictive umask", async () => {
  let modesWhileUpdating: number[] = [];
  docker.onCall = (args) => {
    if (modesWhileUpdating.length === 0 && args.includes("label=org.openmapx.migration=api"))
      modesWhileUpdating = [
        statSync(dirname(statusFile())).mode & 0o777,
        statSync(statusFile()).mode & 0o777,
      ];
  };
  const umask = process.umask(0o077);
  try {
    await runApply({ migrationExit: 1 });
  } finally {
    process.umask(umask);
  }
  expect(modesWhileUpdating).toEqual([0o755, 0o644]);
  expect(statSync(dirname(statusFile())).mode & 0o777).toBe(0o755);
  expect(statSync(statusFile()).mode & 0o777).toBe(0o644);
});

it("leaves a generation made current after its commit when it restores", async () => {
  const G2 = await commitGeneration(rootDir, current);
  await coreServices.makeGenerationCurrent(infraDir, G0);
  let migrated = false;
  docker.onCall = (args) => {
    if (args.includes("run")) migrated = true;
    else if (migrated && args.includes("exec") && currentGeneration() !== G2) {
      const pointer = join(infraDir, coreServices.CONFIGURATION_DIRECTORY, "current");
      symlinkSync(`generations/${G2}`, `${pointer}.swap`);
      renameSync(`${pointer}.swap`, pointer);
    }
  };
  await expect(runApply({ migrationExit: 1 })).resolves.toBe("contained");
  expect(currentGeneration()).toBe(G2);
  expect(readProgress().committedRevisionId).toBe(
    generationIds().find((id) => id !== G0 && id !== G2),
  );
  expect(docker.started()).toContain(apiContainerOfG0);
});

it("ends contained when fingerprintBefore cannot be read, before rendering", async () => {
  docker.unreadableUntil = T0 + 400_000;
  await expect(runApply()).resolves.toBe("contained");
  expect(generationIds()).toEqual([G0]);
  expect(readProgress()).toMatchObject({ outcome: "contained", fingerprintBefore: null });
});

it("ends contained with G0 current when the render throws", async () => {
  editService(rootDir, "redis", (manifest) => {
    manifest.container = "broken" as never;
  });
  await expect(runApply()).resolves.toBe("contained");
  expect(currentGeneration()).toBe(G0);
});

it("ends partial, keeps G1 and leaves API N stopped when the forward deadline passes right after a committed migration", async () => {
  await expect(
    runApply({
      migrates: true,
      onMigrationEnd: () => {
        clock.t = childDeadline - HELPER_FORWARD_MARGIN_MS + 1;
      },
    }),
  ).resolves.toBe("partial");
  expect(currentGeneration()).toBe(committedGeneration());
  expect(docker.stopped()).toContain(apiContainerOfG0);
  expect(docker.started()).not.toContain(apiContainerOfG0);
  expect(readUpdateStatus()).toMatchObject({ state: "failed", outcome: "partial" });
});

it("does nothing more when the migration ends unknown", async () => {
  await expect(runApply({ migrationResult: "unknown" })).resolves.toBe("unknown");
  expect(docker.started()).toEqual([]);
  expect(currentGeneration()).toBe(committedGeneration());
  expect(readUpdateStatus()).toMatchObject({ state: "failed", outcome: "unknown" });
});

it("ends contained when an image is missing, before rendering", async () => {
  docker.missing.add(planImages[0] ?? "");
  await expect(runApply()).resolves.toBe("contained");
  expect(currentGeneration()).toBe(G0);
  expect(generationIds()).toEqual([G0]);
});

it("ends contained when the helper's image is not the one the update names", async () => {
  update = { ...update, to: { ...candidate, helperImageId: imageIdOf("another agent") } };
  await expect(runApply()).resolves.toBe("contained");
  expect(generationIds()).toEqual([G0]);
});

it("ends contained when the current generation is not the update's original", async () => {
  const G2 = await commitGeneration(rootDir, current);
  await expect(runApply()).resolves.toBe("contained");
  expect(currentGeneration()).toBe(G2);
  expect(generationIds().sort()).toEqual([G0, G2].sort());
});

it("refuses forward work past deadline minus two hours but still restores", async () => {
  await expect(
    runApply({
      migrationRunning: true,
      onMigrationStart: () => {
        clock.t = childDeadline - HELPER_FORWARD_MARGIN_MS + 1;
      },
    }),
  ).resolves.toBe("contained");
  expect(docker.stopCalls()).toContainEqual(["stop", "-t", "60", expect.any(String)]);
  expect(docker.started()).toContain(apiContainerOfG0);
  expect(currentGeneration()).toBe(G0);
});

it("restores past the child's deadline", async () => {
  await expect(
    runApply({
      migrationRunning: true,
      onMigrationStart: () => {
        clock.t = childDeadline + HOUR;
      },
    }),
  ).resolves.toBe("contained");
  expect(docker.started()).toContain(apiContainerOfG0);
  expect(currentGeneration()).toBe(G0);
});

it("restores after a cancel and settles its child known", async () => {
  await expect(
    runApply({
      migrationRunning: true,
      onMigrationStart: async () => {
        await store.update((leases) => leaseRules.cancel(leases, { leaseId, key: A }));
      },
    }),
  ).resolves.toBe("contained");
  expect(docker.started()).toContain(apiContainerOfG0);
  expect(leaseChild()).toMatchObject({
    state: "settled",
    settlement: { outcome: "contained", publication: "committed" },
  });
});

it("settles its child known when the outcome is unknown", async () => {
  await runApply({ migrationResult: "unknown" });
  expect(leaseChild()).toMatchObject({ state: "settled", settlement: { outcome: "committed" } });
});

it("refuses a second start of the same attempt", async () => {
  await runApply();
  await expect(runApply()).rejects.toThrow("Release helper already started");
});

it("adopts its child before any other effect", async () => {
  await store.update((leases) => leaseRules.cancel(leases, { leaseId, key: A }));
  await expect(runApply()).rejects.toThrow();
  expect(docker.calls).toEqual([]);
  expect(() => statSync(statusFile())).toThrow();
});

it("a host-CLI attempt checks its root and leaves the root to its launcher", async () => {
  store = openLeaseStore({ directory: leaseStoreDirectory(infraDir), purpose: "test" });
  await store.update((leases) => {
    leases.splice(0);
  });
  await recordLease("host-cli");
  await expect(runApply({ migrationExit: 1 })).resolves.toBe("contained");
  expect(store.get(leaseId)).toMatchObject({ state: "held" });
  expect(store.get(leaseId)?.settlement).toBeUndefined();
  expect(dirname(statusFile())).toBe(join(infraDir, "state", "web"));
});
