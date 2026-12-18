import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import {
  LEASE_STORE_FILE,
  type LeaseStore,
  leaseRules,
  leaseStoreDirectory,
  MAINTENANCE_NAMESPACE,
  maintenanceFileSchema,
  openLeaseStore,
  rootLeaseId,
} from "@openmapx/core/build-artifacts";
import {
  type ExecutionRef,
  type ReleaseAttemptRecord,
  type ReleaseUpdateRecord,
  releaseAttemptRecordSchema,
  releasePlanRecordSchema,
  releaseProgressSchema,
  releaseUpdateRecordSchema,
} from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { releaseLeaseTree } from "../../core/src/build-artifacts/__fixtures__/release-lease-tree";
import { leaseStoreRecordSchema } from "../../core/src/ops/lease-records";
import { pendingServices, runApplyMode } from "../src/release-helper/apply";
import { commitRevisionId, HELPER_FORWARD_MARGIN_MS } from "../src/release-helper/attempt";
import { ProgressWriter } from "../src/release-helper/progress";
import { renderCandidate } from "../src/release-helper/render";
import {
  clock,
  containerIdOf,
  docker,
  generationContainers,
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
const EARLIER = "5e4d3c2b-1a09-4f8e-9d7c-6b5a4f3e2d1c";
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
  const selected = [...coreServices.DEFAULT_SELECTED_SERVICE_IDS, "transitous-runner"];
  coreServices.writeServiceSelectionFile(infraDir, selected);
  G0 = await commitGeneration(rootDir, current, selected);
  // Compose labels a container with the canonical compose file a stack command names.
  const g0File = realpathSync(coreServices.configurationGenerationComposeFile(infraDir, G0));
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
    apiJobId: "test-agent-job",
    maintenanceId: U,
    from: {
      releaseId: current.release,
      manifestDigest: `sha256:${coreServices.releaseManifestDigest(current)}`,
      ociDigest: null,
      revisionId: G0,
      agentImageId: imageIdOf(current.images.cli),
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
  signal?: AbortSignal;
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
    signal: options.signal ?? new AbortController().signal,
    clock: testClock,
  });
}

/** An earlier attempt of the update, as its launcher recorded it beside this one. */
function writeEarlierAttempt(): void {
  const directory = coreServices.releaseUpdateDirectory(infraDir, U);
  coreServices.writeReleaseRecordAtomically(join(directory, "attempt-1.json"), {
    ...attempt,
    attemptId: EARLIER,
    leaseChild: EARLIER,
  });
  coreServices.writeReleaseRecordAtomically(join(directory, "attempt-2.json"), attempt);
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

it("plans and commits releases from unchanged, rotated and removed host credentials", async () => {
  const variable = "SERVICE_DAWARICH_APP_OIDC_CLIENT_SECRET";
  for (const value of ["marker-initial", "marker-initial", "marker-rotated", undefined]) {
    writeFileSync(
      join(infraDir, ".env"),
      `DOMAIN=maps.example.org\n${value ? `${variable}=${value}\n` : ""}`,
    );
    const request = { rootDir, update: { to: candidate } };
    const plan = await renderCandidate({ ...request, commit: false });
    roots.push(dirname(plan.composeFile));
    expect(readFileSync(plan.composeFile, "utf8")).not.toContain("marker-");
    const result = await renderCandidate({ ...request, commit: true });
    const secret = join(
      dirname(result.composeFile),
      coreServices.GENERATED_SECRETS_DIRNAME,
      "dawarich-app",
      "OIDC_CLIENT_SECRET",
    );
    expect(existsSync(secret) ? readFileSync(secret, "utf8") : undefined).toBe(value);
    expect(
      coreServices.readGenerationConfiguration(infraDir, result.revisionId).serviceSecrets,
    ).not.toContainEqual(expect.objectContaining({ serviceId: "dawarich-app" }));
  }
});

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

it("ends unknown and leaves a generation made current after its commit when it restores", async () => {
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
  await expect(runApply({ migrationExit: 1 })).resolves.toBe("unknown");
  expect(currentGeneration()).toBe(G2);
  expect(readProgress()).toMatchObject({
    outcome: "unknown",
    committedRevisionId: generationIds().find((id) => id !== G0 && id !== G2),
  });
  expect(readProgress().message).toMatch(/another configuration generation became current/);
  expect(readUpdateStatus()).toMatchObject({ state: "failed", outcome: "unknown" });
  expect(leaseChild()).toMatchObject({ state: "settled", settlement: { outcome: "committed" } });
  expect(docker.started()).toContain(apiContainerOfG0);
});

it("ends unknown, never contained, when its own committed generation is already current", async () => {
  writeEarlierAttempt();
  const G1 = await renderCandidate({
    rootDir,
    update: { to: candidate },
    commit: true,
    expectedCurrentRevisionId: G0,
    revisionId: commitRevisionId(U, EARLIER),
  });
  await expect(runApply()).resolves.toBe("unknown");
  expect(currentGeneration()).toBe(G1.revisionId);
  expect(generationIds().sort()).toEqual([G0, G1.revisionId].sort());
  expect(readProgress()).toMatchObject({
    outcome: "unknown",
    committedRevisionId: G1.revisionId,
  });
  expect(docker.recreates).toEqual([]);
  expect(docker.composeRuns()).toEqual([]);
  expect(readUpdateStatus()).toMatchObject({ state: "failed", outcome: "unknown" });
});

it("does not take another generation pinning the candidate for its own commit", async () => {
  writeEarlierAttempt();
  const G2 = await renderCandidate({
    rootDir,
    update: { to: candidate },
    commit: true,
    expectedCurrentRevisionId: G0,
  });
  await expect(runApply()).resolves.toBe("contained");
  expect(currentGeneration()).toBe(G2.revisionId);
  expect(readProgress()).toMatchObject({ outcome: "contained", committedRevisionId: null });
  expect(readProgress().message).toMatch(/not the update's original/);
});

it("does not take a generation pinning the candidate for its own commit when an earlier attempt recorded another", async () => {
  writeEarlierAttempt();
  const recorded = await commitGeneration(rootDir, current);
  await coreServices.makeGenerationCurrent(infraDir, G0, { expectedCurrentRevisionId: recorded });
  const G2 = await renderCandidate({
    rootDir,
    update: { to: candidate },
    commit: true,
    expectedCurrentRevisionId: G0,
    revisionId: commitRevisionId(U, EARLIER),
  });
  new ProgressWriter(infraDir, { ...attempt, attemptId: EARLIER }, testClock).record({
    committedRevisionId: recorded,
    phase: "committed",
  });
  await expect(runApply()).resolves.toBe("contained");
  expect(currentGeneration()).toBe(G2.revisionId);
});

it("ends unknown when an earlier attempt's progress names the current generation as its commit", async () => {
  const G2 = await commitGeneration(rootDir, current);
  new ProgressWriter(infraDir, { ...attempt, attemptId: EARLIER }, testClock).record({
    committedRevisionId: G2,
    phase: "committed",
  });
  await expect(runApply()).resolves.toBe("unknown");
  expect(currentGeneration()).toBe(G2);
  expect(readProgress()).toMatchObject({ outcome: "unknown", committedRevisionId: G2 });
  expect(docker.recreates).toEqual([]);
});

it("does not start a fresh apply from unreadable progress", async () => {
  const directory = coreServices.releaseUpdateDirectory(infraDir, U);
  coreServices.writeReleaseRecordAtomically(join(directory, "attempt-1.json"), attempt);
  writeFileSync(join(directory, "progress.json"), "{", { mode: 0o600 });
  await expect(runApply()).resolves.toBe("unknown");
  expect(currentGeneration()).toBe(G0);
  expect(readProgress().phase).not.toBe("verifying");
});

it("ends contained when fingerprintBefore cannot be read, before rendering", async () => {
  docker.unreadableUntil = T0 + 400_000;
  await expect(runApply()).resolves.toBe("contained");
  expect(generationIds()).toEqual([G0]);
  expect(readProgress()).toMatchObject({ outcome: "contained", fingerprintBefore: null });
});

function addLegacyAgent() {
  const prior = serviceContainer(
    "ops-agent",
    realpathSync(coreServices.configurationGenerationComposeFile(infraDir, G0)),
  );
  docker.containers.push(prior);
  return prior;
}

it("leaves the old agent running when the render throws before commit", async () => {
  const prior = addLegacyAgent();
  editService(rootDir, "redis", (manifest) => {
    manifest.container = "broken" as never;
  });
  await expect(runApply()).resolves.toBe("contained");
  expect(currentGeneration()).toBe(G0);
  expect(docker.containers).toContain(prior);
  expect(prior.running).toBe(true);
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

it("keeps a verification failure contained when Docker cannot list services", async () => {
  update = { ...update, backupId: null };
  docker.onCall = () => {
    throw Error("Docker unavailable");
  };
  await expect(runApply()).resolves.toBe("contained");
  expect(currentGeneration()).toBe(G0);
  expect(readProgress()).toMatchObject({ outcome: "contained", phase: "verifying" });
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

it("uses the host update's own plan even when a preview for the same release disappears", async () => {
  await store.update((leases) => {
    leases.splice(0);
  });
  await recordLease("host-cli");
  update = { ...update, apiJobId: null, maintenanceId: null };
  const shared = join(
    coreServices.releasePlanDirectory(infraDir, candidate.manifestDigest),
    "plan.json",
  );
  coreServices.writeReleaseRecordAtomically(
    join(coreServices.releaseUpdateDirectory(infraDir, U), "plan.json"),
    coreServices.readReleaseRecord(shared),
  );
  rmSync(shared);
  await expect(runApply()).resolves.toBe("committed");
});

it("refuses a host update without its own plan even when a shared preview exists", async () => {
  await store.update((leases) => {
    leases.splice(0);
  });
  await recordLease("host-cli");
  update = { ...update, apiJobId: null, maintenanceId: null };
  await expect(runApply()).resolves.toBe("contained");
  expect(currentGeneration()).toBe(G0);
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

/** Every service of G0 runs in a container G0 created, as after its own update. */
function installed(): void {
  docker.containers = generationContainers(
    realpathSync(coreServices.configurationGenerationComposeFile(infraDir, G0)),
  );
}

/** Changes a service's definition in the candidate, so the update replaces it. */
function definitionChanges(serviceId: string): void {
  editService(rootDir, serviceId, (manifest) => {
    manifest.container.environment = {
      ...(manifest.container.environment as Record<string, string>),
      OPENMAPX_CHANGED_BY_CANDIDATE: "1",
    };
  });
}

/** The candidate's selection adds a service G0 does not define. */
function g1Adds(serviceId: string): void {
  coreServices.writeServiceSelectionFile(infraDir, [
    ...coreServices.DEFAULT_SELECTED_SERVICE_IDS,
    serviceId,
  ]);
}

/**
 * Every file under `state/ops-agent`, relative to it, but what a generation
 * renders: the generations, their content-addressed service files and the
 * Traefik routes making a generation current restores.
 */
function filesUnder(directory: string): string[] {
  const rendered = [
    join(infraDir, coreServices.CONFIGURATION_DIRECTORY),
    join(directory, "service-files"),
    join(directory, "traefik"),
  ];
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => rendered.every((root) => relative(root, path).startsWith("..")))
    .map((path) => relative(directory, path));
}

/** Parses an agent state file with the schema the release that wrote it before the update reads it with. */
function parseWithPreviousReleaseSchema(path: string): void {
  const name = basename(path);
  if (name.endsWith(".lock")) return;
  const raw = () => JSON.parse(readFileSync(path, "utf8"));
  if (name === LEASE_STORE_FILE) {
    const store = raw();
    expect(store.version).toBe(1);
    for (const lease of store.leases) leaseStoreRecordSchema.parse(lease);
  } else if (path.split("/").includes(MAINTENANCE_NAMESPACE)) maintenanceFileSchema.parse(raw());
  else if (name === "plan.json") releasePlanRecordSchema.parse(raw());
  else if (name === "update.json") releaseUpdateRecordSchema.parse(raw());
  else if (name === "progress.json") releaseProgressSchema.parse(raw());
  else if (/^attempt-[0-9]+\.json$/.test(name)) releaseAttemptRecordSchema.parse(raw());
  else if (path === coreServices.serviceSelectionPath(infraDir))
    expect(coreServices.readServiceSelectionFile(infraDir)).not.toBeNull();
  else throw Error(`No schema reads ${path}`);
}

it("records the committed revision before touching any service", async () => {
  installed();
  docker.failOnFirstRecreate();
  const changes: Parameters<ProgressWriter["record"]>[0][] = [];
  const record = ProgressWriter.prototype.record;
  vi.spyOn(ProgressWriter.prototype, "record").mockImplementation(function (
    this: ProgressWriter,
    change,
  ) {
    changes.push(change);
    record.call(this, change);
  });
  await runApply({ migrates: false });
  const committedAt = changes.findIndex((change) => typeof change.committedRevisionId === "string");
  const attemptedAt = changes.findIndex((change) =>
    change.services?.some((service) => service.phase === "recreate_attempted"),
  );
  expect(committedAt).toBeGreaterThanOrEqual(0);
  expect(attemptedAt).toBeGreaterThan(committedAt);
});

it("rolls back in reverse order when a service fails and the fingerprint is unchanged", async () => {
  installed();
  definitionChanges("postgis");
  docker.unhealthyAfterRecreate("web");
  await expect(runApply({ migrates: false })).resolves.toBe("rolled_back");
  // data-manager and transitous-runner are release-pinned and not protected, so
  // they are replaced first and rolled back last.
  expect(docker.recreatedFrom(G0)).toEqual(["web", "postgis", "transitous-runner", "data-manager"]);
  expect(currentGeneration()).toBe(G0);
  expect(readUpdateStatus()).toMatchObject({ state: "none", outcome: "rolled_back" });
  expect(readProgress()).toMatchObject({ outcome: "rolled_back", failedService: "web" });
  expect(leaseChild()).toMatchObject({
    state: "settled",
    settlement: { outcome: "contained", publication: "committed" },
  });
});

it("rollback stops and removes a service G0 does not define instead of recreating it", async () => {
  installed();
  g1Adds("martin");
  docker.unhealthyAfterRecreate("web");
  await expect(runApply({ migrates: false })).resolves.toBe("rolled_back");
  expect(docker.recreatedFrom(committedGeneration() ?? "")).toContain("martin");
  expect(docker.removed()).toContain("martin");
  expect(docker.recreatedFrom(G0)).not.toContain("martin");
});

it("ends partial without rollback when the migration committed, keeping G1", async () => {
  installed();
  docker.unhealthyAfterRecreate("api");
  await expect(runApply({ migrates: true })).resolves.toBe("partial");
  expect(currentGeneration()).toBe(committedGeneration());
  expect(docker.recreatedFrom(G0)).toEqual([]);
  expect(readProgress()).toMatchObject({ outcome: "partial", failedService: "api" });
  expect(readUpdateStatus()).toMatchObject({ state: "failed", outcome: "partial" });
});

it("ends unknown when a rollback recreate fails", async () => {
  installed();
  definitionChanges("postgis");
  docker.unhealthyAfterRecreate("web");
  docker.failRecreateFrom(G0, "postgis");
  await expect(runApply({ migrates: false })).resolves.toBe("unknown");
  expect(docker.recreatedFrom(G0)).toEqual(["web", "postgis", "transitous-runner", "data-manager"]);
});

it("ends unknown when a newer generation became current before the rollback", async () => {
  const G2 = await commitGeneration(rootDir, current);
  await coreServices.makeGenerationCurrent(infraDir, G0);
  installed();
  docker.unhealthyAfterRecreate("web");
  docker.onCall = (args) => {
    if (args[0] === "compose" && args.includes("exec") && docker.recreates.length > 0) {
      const pointer = join(infraDir, coreServices.CONFIGURATION_DIRECTORY, "current");
      symlinkSync(`generations/${G2}`, `${pointer}.swap`);
      renameSync(`${pointer}.swap`, pointer);
    }
  };
  await expect(runApply({ migrates: false })).resolves.toBe("unknown");
  expect(currentGeneration()).toBe(G2);
  expect(docker.recreatedFrom(G0)).toEqual([]);
  expect(readProgress().message).toMatch(/another configuration generation became current/);
});

it("notes in progress that the original generation recorded no Traefik routes to restore", async () => {
  installed();
  definitionChanges("postgis");
  docker.unhealthyAfterRecreate("web");
  rmSync(
    join(
      dirname(realpathSync(coreServices.configurationGenerationComposeFile(infraDir, G0))),
      "traefik",
      "dynamic",
    ),
    { recursive: true },
  );
  await expect(runApply({ migrates: false })).resolves.toBe("rolled_back");
  expect(readProgress().message).toMatch(
    /; the original generation recorded no Traefik routes to restore$/,
  );
});

it("never lets Compose pull an image while it migrates or recreates", async () => {
  installed();
  await expect(runApply({ migrates: true })).resolves.toBe("committed");
  const effects = docker
    .composeCalls()
    .filter((args) => ["up", "run"].includes(args[args.indexOf("-f") + 2] ?? ""));
  expect(effects.map((args) => args[args.indexOf("-f") + 2])).toEqual(
    expect.arrayContaining(["up", "run"]),
  );
  for (const args of effects) expect(args[args.indexOf("--pull") + 1]).toBe("never");
});

it("does not commit when the soak runs past the forward deadline", async () => {
  installed();
  docker.onCall = () => {
    if (readProgressIfAny()?.phase === "soaking")
      clock.t = Math.max(clock.t, childDeadline - HELPER_FORWARD_MARGIN_MS + 1);
  };
  await expect(runApply()).resolves.toBe("rolled_back");
  expect(readProgress()).toMatchObject({ outcome: "rolled_back", failedService: null });
  expect(currentGeneration()).toBe(G0);
});

it("renders the selection .env pins: a service it leaves out is not started", async () => {
  installed();
  g1Adds("martin");
  writeFileSync(
    join(infraDir, ".env"),
    `DOMAIN=maps.example.org\n${coreServices.SERVICE_SELECTION_ENV}=${coreServices.DEFAULT_SELECTED_SERVICE_IDS.join(",")}\n`,
  );
  await expect(runApply()).resolves.toBe("committed");
  const G1 = committedGeneration() ?? "";
  expect(coreServices.readAppliedComposeServiceIds(infraDir, G1)).not.toContain("martin");
  expect(docker.recreated()).not.toContain("martin");
});

it("leaves the selection .env pins as configured when it rolls back", async () => {
  installed();
  definitionChanges("postgis");
  docker.unhealthyAfterRecreate("web");
  writeFileSync(
    join(infraDir, ".env"),
    `DOMAIN=maps.example.org\n${coreServices.SERVICE_SELECTION_ENV}=${coreServices.DEFAULT_SELECTED_SERVICE_IDS.join(",")}\n`,
  );
  rmSync(coreServices.serviceSelectionPath(infraDir), { force: true });
  await expect(runApply({ migrates: false })).resolves.toBe("rolled_back");
  expect(currentGeneration()).toBe(G0);
  expect(existsSync(coreServices.serviceSelectionPath(infraDir))).toBe(false);
});

it("ends unknown when the stopped API container does not start again", async () => {
  docker.failStart.add(apiContainerOfG0);
  await expect(runApply({ migrationExit: 1 })).resolves.toBe("unknown");
});

it("rolls back past the child's deadline, because restoring is never refused by a deadline", async () => {
  installed();
  docker.unhealthyAfterRecreate("web");
  docker.onCall = (args) => {
    if (args[0] === "compose" && args.includes("exec") && docker.recreates.length > 0)
      clock.t = childDeadline + HOUR;
  };
  await expect(runApply({ migrates: false })).resolves.toBe("rolled_back");
  expect(docker.recreatedFrom(G0)).toContain("web");
});

it("commits, settles the child and exits 0 when everything is healthy", async () => {
  installed();
  await expect(runApply()).resolves.toBe("committed");
  expect(leaseChild()).toMatchObject({
    state: "settled",
    settlement: { outcome: "committed", publication: "committed" },
  });
  expect(readUpdateStatus()).toMatchObject({ state: "none", outcome: "committed" });
  expect(readProgress()).toMatchObject({ outcome: "committed", failedService: null });
  expect(currentGeneration()).toBe(committedGeneration());
  expect(committedGeneration()).toBe(commitRevisionId(U, A));
  expect(docker.recreated().at(-1)).toBe("api");
  expect(clock.t - T0).toBeGreaterThanOrEqual(60_000);
});

it.each([true, false])(
  "removes the previous installation's operations service (running=%s)",
  async (running) => {
    installed();
    const prior = addLegacyAgent();
    prior.running = running;
    const outcomes: unknown[] = [];
    docker.onCall = (args) => {
      if (args[1] === prior.id && (args[0] === "stop" || args[0] === "rm"))
        outcomes.push(readProgress().outcome);
    };
    await expect(runApply()).resolves.toBe("committed");
    expect(outcomes).toEqual(["partial", "partial"]);
    expect(readProgress().outcome).toBe("committed");
    expect(
      docker.calls.filter(
        (args) => args.includes(prior.id) && ["stop", "rm"].includes(args[0] ?? ""),
      ),
    ).toEqual([
      ["stop", prior.id],
      ["rm", prior.id],
    ]);
    expect(docker.containers.some((container) => container.serviceId === "ops-agent")).toBe(false);
  },
);

it("leaves a container from another installation alone", async () => {
  installed();
  const foreign = serviceContainer("ops-agent", "/other/infra/docker/compose.yml");
  docker.containers.push(foreign);
  await expect(runApply()).resolves.toBe("contained");
  expect(docker.containers).toContain(foreign);
  expect(foreign.running).toBe(true);
});

it("commits when a container listed for an observation is removed before Docker inspects it", async () => {
  installed();
  const oneOff = {
    ...serviceContainer(
      "api",
      realpathSync(coreServices.configurationGenerationComposeFile(infraDir, G0)),
    ),
    id: containerIdOf("api one-off"),
    labels: {
      "com.docker.compose.project": "openmapx",
      "com.docker.compose.service": "api",
      "com.docker.compose.oneoff": "True",
    },
  };
  let removals = 0;
  // Every listing finds the one-off and every inspect after it finds it gone,
  // as a finished `compose run --rm` or a recreated service's old container.
  docker.onCall = (args) => {
    if (args[0] !== "container") return;
    if (args[1] === "ls" && !docker.containers.includes(oneOff)) docker.containers.push(oneOff);
    if (args[1] === "inspect" && args.includes(oneOff.id)) {
      docker.containers = docker.containers.filter((container) => container !== oneOff);
      removals++;
    }
  };
  await expect(runApply()).resolves.toBe("committed");
  expect(removals).toBeGreaterThan(0);
  expect(readProgress()).toMatchObject({ outcome: "committed", message: null });
  const services = readProgress().services as { id: string; containerId: string | null }[];
  expect(services.find((service) => service.id === "api")?.containerId).not.toBe(oneOff.id);
  expect(services.every((service) => service.containerId !== null)).toBe(true);
});

it("observes a service without a healthcheck with no health instead of failing the observation", async () => {
  installed();
  const unchecked = docker.containers.filter((container) => container.health === undefined);
  expect(unchecked.length).toBeGreaterThan(0);
  await expect(runApply()).resolves.toBe("committed");
  const services = readProgress().services as { id: string; health: string | null }[];
  for (const container of unchecked)
    if (services.some((service) => service.id === container.serviceId))
      expect(services.find((service) => service.id === container.serviceId)?.health).toBeNull();
});

it.each(["outage", "cancel"])(
  "contains a %s during the volume probe without a backup",
  async (failure) => {
    installed();
    const g0Postgis = coreServices.readGenerationServiceVolumes(infraDir, G0).postgis?.image ?? "";
    const candidatePostgis = `ghcr.io/baosystems/postgis:19-3.6@sha256:${"6".repeat(64)}`;
    editService(rootDir, "postgis", (manifest) => {
      manifest.container.tag = "19-3.6";
      manifest.container.digest = `sha256:${"6".repeat(64)}`;
    });
    docker.engines = {
      majors: { [g0Postgis]: 18, [candidatePostgis]: 19 },
      volumes: ["openmapx_openmapx-pgdata"],
      listing: "18\n",
    };
    update = { ...update, backupId: null };
    const controller = new AbortController();
    let probed = false;
    docker.onCall = (args) => {
      if (args[0] === "run" && args.includes("--read-only")) {
        probed = true;
        if (failure === "cancel") controller.abort();
      }
      if (probed && (failure === "outage" || args[0] === "container")) throw Error("offline");
    };
    await expect(runApply({ signal: controller.signal })).resolves.toBe("contained");
    expect(probed).toBe(true);
    expect(readProgress().phase).toBe("verifying");
    expect(currentGeneration()).toBe(G0);
    expect(readProgress().committedRevisionId).toBeNull();
  },
);

it("commits postgis held at G0's image while its volume holds only the previous major, and records the hold", async () => {
  installed();
  const g0Postgis = coreServices.readGenerationServiceVolumes(infraDir, G0).postgis?.image ?? "";
  const candidatePostgis = `ghcr.io/baosystems/postgis:19-3.6@sha256:${"6".repeat(64)}`;
  editService(rootDir, "postgis", (manifest) => {
    manifest.container.tag = "19-3.6";
    manifest.container.digest = `sha256:${"6".repeat(64)}`;
  });
  docker.engines = {
    majors: { [g0Postgis]: 18, [candidatePostgis]: 19 },
    volumes: ["openmapx_openmapx-pgdata"],
    listing: "18\n",
  };
  await expect(runApply()).resolves.toBe("committed");
  const g1 = committedGeneration() ?? "";
  expect(coreServices.readGenerationServiceVolumes(infraDir, g1).postgis?.image).toBe(g0Postgis);
  expect(coreServices.readEngineHolds(infraDir)).toEqual([
    { serviceId: "postgis", imageMajor: 19, foundMajors: [18], heldImage: g0Postgis },
  ]);
  expect(docker.recreated()).not.toContain("postgis");
});

it("ends contained before the commit when postgis's new image cannot be inspected", async () => {
  installed();
  const g0Postgis = coreServices.readGenerationServiceVolumes(infraDir, G0).postgis?.image ?? "";
  const candidatePostgis = `ghcr.io/baosystems/postgis:19-3.6@sha256:${"6".repeat(64)}`;
  editService(rootDir, "postgis", (manifest) => {
    manifest.container.tag = "19-3.6";
    manifest.container.digest = `sha256:${"6".repeat(64)}`;
  });
  docker.engines = {
    majors: { [g0Postgis]: 18 },
    volumes: ["openmapx_openmapx-pgdata"],
    listing: "18\n",
  };
  docker.missing.add(candidatePostgis);
  await expect(runApply()).resolves.toBe("contained");
  expect(currentGeneration()).toBe(G0);
  expect(readProgress()).toMatchObject({
    outcome: "contained",
    committedRevisionId: null,
    message: expect.stringContaining(`The image ${candidatePostgis} of postgis cannot be read`),
  });
  expect(docker.calls.some((args) => args[0] === "run" && args.includes("--network"))).toBe(false);
});

it("records no hold when nothing is held", async () => {
  installed();
  await expect(runApply()).resolves.toBe("committed");
  const g1 = committedGeneration() ?? "";
  expect(coreServices.readGenerationEngineHolds(infraDir, g1)).toEqual([]);
  expect(
    readFileSync(
      join(
        dirname(coreServices.configurationGenerationComposeFile(infraDir, g1)),
        coreServices.GENERATION_ENGINE_HOLDS_FILE,
      ),
      "utf8",
    ),
  ).toContain('"holds": []');
});

it("fails the soak and rolls back when a replaced service restarts", async () => {
  installed();
  const prior = addLegacyAgent();
  docker.onCall = () => {
    const api = docker.containers.find(
      (container) =>
        container.serviceId === "api" && container.labels["com.docker.compose.oneoff"] === "False",
    );
    if (readProgressIfAny()?.phase === "soaking" && api) api.restartCount = 1;
  };
  await expect(runApply()).resolves.toBe("rolled_back");
  expect(docker.containers).toContain(prior);
  expect(prior.running).toBe(true);
  expect(readProgress()).toMatchObject({ failedService: "api" });
  expect(docker.recreatedFrom(G0).at(0)).toBe("api");
});

it("writes no agent state file in a form the previous release cannot read before it commits", async () => {
  installed();
  docker.unhealthyAfterRecreate("web");
  // The agent's state and the lease store beside it.
  const state = join(infraDir, "state");
  const before = ["ops-agent", "leases"].flatMap((directory) =>
    filesUnder(join(state, directory)).map((file) => join(directory, file)),
  );
  expect(before).toContain(join("leases", LEASE_STORE_FILE));
  await expect(runApply({ migrates: false })).resolves.toBe("rolled_back");
  for (const file of before)
    expect(() => parseWithPreviousReleaseSchema(join(state, file))).not.toThrow();
  expect(() => coreServices.readGenerationRelease(infraDir, G0)).not.toThrow();
});

function readProgressIfAny(): Record<string, unknown> | undefined {
  try {
    return readProgress();
  } catch {
    return undefined;
  }
}

it("never counts a service as replaced by a container another installation created from the same generation", async () => {
  installed();
  const web = docker.containers.find((container) => container.serviceId === "web");
  if (!web) throw Error("no web container");
  const other = "/srv/other/infra/docker";
  web.labels["com.docker.compose.project.config_files"] = join(
    other,
    coreServices.CONFIGURATION_GENERATIONS,
    G0,
    coreServices.GENERATED_COMPOSE_FILE,
  );
  web.labels["com.docker.compose.project.working_dir"] =
    coreServices.configurationGenerationBasePath(other, G0);
  await expect(pendingServices(infraDir, G0, [{ id: "web", phase: "verified" }])).rejects.toThrow(
    /the service web but was not created from this installation's configuration/,
  );
});
