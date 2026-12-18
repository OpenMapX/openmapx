import { readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type LeaseStore,
  leaseRules,
  leaseStoreDirectory,
  openLeaseStore,
  rootLeaseId,
} from "@openmapx/core/build-artifacts";
import {
  type ExecutionRef,
  type ReleaseAttemptRecord,
  type ReleaseProgress,
  type ReleaseUpdateRecord,
  releasePlanRecordSchema,
} from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { releaseLeaseTree } from "../../core/src/build-artifacts/__fixtures__/release-lease-tree";
import { commitRevisionId } from "../src/release-helper/attempt";
import { ProgressWriter } from "../src/release-helper/progress";
import { renderCandidate } from "../src/release-helper/render";
import { observeResumePoint, runResolveMode } from "../src/release-helper/resolve";
import {
  clock,
  containerIdOf,
  docker,
  type FakeContainer,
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

const restores = vi.hoisted(() => [] as unknown[]);
vi.mock("../src/lib/backup-restore", () => ({
  restoreBackup: vi.fn(async (_infraDir: string, input: unknown) => {
    restores.push(input);
    return { stopped: [] };
  }),
}));

const U = "3d0f7c2e-5b8a-4e1f-9c6d-2a7b8e9f0a1b";
const A1 = "8a2b4c6d-1e3f-4a5b-8c7d-9e0f1a2b3c4d";
const A2 = "5e4d3c2b-1a09-4f8e-9d7c-6b5a4f3e2d1c";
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
const atCandidateHead: coreServices.DatabaseFingerprint = {
  newestMigrationAt: head.when,
  extensionMigrations: { count: 0, newestAppliedAt: null },
};
const before: coreServices.DatabaseFingerprint = {
  ...atCandidateHead,
  newestMigrationAt: head.when - 86_400_000,
};
const apiN = containerIdOf("api");
const leftoverMigrationContainer = containerIdOf("leftover-migration");
const PINNED = coreServices.RELEASE_PINNED_SERVICE_IDS as readonly string[];

let rootDir: string;
let infraDir: string;
let G0: string;
let G1: string;
let store: LeaseStore;
let interrupted: ReleaseAttemptRecord;
let attempt: ReleaseAttemptRecord;
let update: ReleaseUpdateRecord;

const owner: ExecutionRef = {
  executor: "ops-agent",
  principal: "api",
  executionId: `job1_${"a".repeat(32)}`,
  operationKey: `opk1_${"b".repeat(32)}`,
  operationFingerprint: "a".repeat(64),
  fingerprint: "b".repeat(64),
  deadlineAt: T0 + 26 * HOUR,
};

beforeEach(async () => {
  restores.splice(0);
  docker.reset();
  clock.t = T0;
  rootDir = emptyInstance();
  roots.push(rootDir);
  infraDir = join(rootDir, "infra", "docker");
  const selected = [...coreServices.DEFAULT_SELECTED_SERVICE_IDS, "transitous-runner"];
  coreServices.writeServiceSelectionFile(infraDir, selected);
  G0 = await commitGeneration(rootDir, current, selected);
  G1 = "";
  docker.containers = generationContainers(composeFileOf(G0));
  docker.database = atCandidateHead;
  coreServices.writeReleaseRecordAtomically(
    join(coreServices.releasePlanDirectory(infraDir, candidate.manifestDigest), "plan.json"),
    releasePlanRecordSchema.parse({
      version: 1,
      images: coreServices.RELEASE_IMAGE_NAMES.map((name) => next.images[name]),
      recreate: coreServices.selfUpdateServiceOrder([...PINNED]),
    }),
  );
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
  const leaseId = rootLeaseId(owner);
  const targets = ["api", "data-manager", "ops-agent", "transitous-runner", "web"];
  store = openLeaseStore({ directory: leaseStoreDirectory(infraDir), purpose: "test" });
  await store.update((leases) => {
    leaseRules.acquire(leases, { owner, ownerKind: "release.finish", targets }, T0);
    const tree = releaseLeaseTree({
      root: { owner, ownerKind: "release.finish", targets },
      step: null,
      attempt: { updateId: U, attemptId: A2, mode: "resolve", number: 2 },
      childDeadlineAt: childDeadline,
    });
    leaseRules.delegate(leases, { leaseId, child: tree.step }, T0);
    leaseRules.delegate(leases, { leaseId, child: tree.helper }, T0);
  });
  const common = {
    version: 1 as const,
    updateId: U,
    leaseId,
    deadlineAt: new Date(childDeadline).toISOString(),
    launchedBy: "ops-agent" as const,
    launcherContainerId: null,
  };
  interrupted = { ...common, attemptId: A1, mode: "apply", leaseChild: A1 };
  attempt = { ...common, attemptId: A2, mode: "resolve", leaseChild: A2 };
  writeAttempts();
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function writeAttempts(): void {
  const directory = coreServices.releaseUpdateDirectory(infraDir, U);
  coreServices.writeReleaseRecordAtomically(join(directory, "update.json"), update);
  coreServices.writeReleaseRecordAtomically(join(directory, "attempt-1.json"), interrupted);
  coreServices.writeReleaseRecordAtomically(join(directory, "attempt-2.json"), attempt);
}

function composeFileOf(revisionId: string): string {
  return realpathSync(coreServices.configurationGenerationComposeFile(infraDir, revisionId));
}

/** Containers of these services as the committed generation created them. */
function createdByG1(serviceIds: readonly string[]): void {
  const fresh = generationContainers(composeFileOf(G1)).filter((container) =>
    serviceIds.includes(container.serviceId),
  );
  docker.containers = [
    ...docker.containers.filter((container) => !serviceIds.includes(container.serviceId)),
    ...fresh.map((container) => ({ ...container, id: containerIdOf(`${container.serviceId}@G1`) })),
  ];
}

interface ProgressState {
  phase?: string;
  outcome?: ReleaseProgress["outcome"];
  committedRevisionId?: string | null;
  services?: { id: string; phase: string }[];
}

/**
 * The instance as an interrupted attempt left it. `pointer: "G0"` with
 * `committed` is a commit the interrupted attempt already moved back from;
 * `foreignCommit` commits the candidate under an identity no attempt of the
 * update derives.
 */
async function state(input: {
  pointer: "G0" | "G1";
  committed?: boolean;
  foreignCommit?: boolean;
  progress: ProgressState | null;
  interruptedMode?: ReleaseAttemptRecord["mode"];
  leftoverMigration?: boolean;
  fingerprint?: coreServices.DatabaseFingerprint;
  fingerprintFailsForMs?: number;
}): Promise<void> {
  if (input.interruptedMode) {
    interrupted = { ...interrupted, mode: input.interruptedMode };
    writeAttempts();
  }
  if (input.pointer === "G1" || input.committed)
    G1 = (
      await renderCandidate({
        rootDir,
        update: { to: candidate },
        commit: true,
        expectedCurrentRevisionId: G0,
        ...(input.foreignCommit ? {} : { revisionId: commitRevisionId(U, A1) }),
      })
    ).revisionId;
  if (input.pointer === "G0" && input.committed)
    await coreServices.makeGenerationCurrent(infraDir, G0, { expectedCurrentRevisionId: G1 });
  const progress = input.progress;
  if (progress) {
    const services = progress.services ?? [];
    if (progress.phase === "migrating") {
      services.push({ id: "api", phase: "stopped" });
      const api = docker.containers.find((container) => container.id === apiN);
      if (api) api.running = false;
    }
    new ProgressWriter(infraDir, interrupted, testClock).record({
      phase: progress.phase ?? "verifying",
      outcome: progress.outcome ?? null,
      fingerprintBefore: { ...before, extensionMigrations: { ...before.extensionMigrations } },
      committedRevisionId:
        progress.committedRevisionId === undefined ? G1 || null : progress.committedRevisionId,
      services: services.map((service) => ({ ...service, imageId: null })),
    });
  }
  if (input.leftoverMigration) docker.containers.push(leftover());
  if (input.fingerprint) docker.database = input.fingerprint;
  if (input.fingerprintFailsForMs) docker.unreadableUntil = T0 + input.fingerprintFailsForMs;
}

function leftover(): FakeContainer {
  return {
    id: leftoverMigrationContainer,
    serviceId: "api",
    image: imageIdOf("api-candidate"),
    running: true,
    labels: {
      "com.docker.compose.project": "openmapx",
      "com.docker.compose.service": "api",
      "com.docker.compose.oneoff": "True",
      "org.openmapx.migration": "api",
      "org.openmapx.migration.update": U,
    },
  };
}

const readStoredProgress = (): ReleaseProgress | null =>
  coreServices.readReleaseProgress(infraDir, U);
const observe = () =>
  observeResumePoint({ infraDir, update, interrupted, progress: readStoredProgress() });
const resolve = () =>
  runResolveMode({
    rootDir,
    attempt,
    update,
    signal: new AbortController().signal,
    clock: testClock,
  });
const currentConfigurationGeneration = (directory: string) =>
  coreServices.currentConfigurationGeneration(directory);
const generationIds = () =>
  readdirSync(join(infraDir, coreServices.CONFIGURATION_GENERATIONS))
    .filter((name) => name.startsWith("cfg1_"))
    .sort();
const readProgress = () =>
  JSON.parse(
    readFileSync(join(coreServices.releaseUpdateDirectory(infraDir, U), "progress.json"), "utf8"),
  );
const renderThrows = () =>
  editService(rootDir, "redis", (manifest) => {
    manifest.container = "broken" as never;
  });
const startFails = (containerId: string) => docker.failStart.add(containerId);

it("continues from verify when the pointer never moved", async () => {
  await state({ pointer: "G0", progress: null });
  await expect(observe()).resolves.toEqual({ from: "verify" });
  await expect(resolve()).resolves.toBe("committed");
  expect(readProgress()).toMatchObject({ attemptId: A2, outcome: "committed" });
});

it.each([true, false])(
  "resumes a host apply from verify using only its own plan (present: %s)",
  async (present) => {
    update = { ...update, apiJobId: null, maintenanceId: null };
    const shared = join(
      coreServices.releasePlanDirectory(infraDir, candidate.manifestDigest),
      "plan.json",
    );
    if (present) {
      coreServices.writeReleaseRecordAtomically(
        join(coreServices.releaseUpdateDirectory(infraDir, U), "plan.json"),
        coreServices.readReleaseRecord(shared),
      );
      rmSync(shared);
    }
    await state({ pointer: "G0", progress: null });
    await expect(observe()).resolves.toEqual({ from: "verify" });
    await expect(resolve()).resolves.toBe(present ? "committed" : "contained");
    expect(currentConfigurationGeneration(infraDir)).toBe(present ? commitRevisionId(U, A2) : G0);
  },
);

it("ends contained with G0 current when the render throws after a resume from verify", async () => {
  await state({ pointer: "G0", progress: null });
  renderThrows();
  await expect(resolve()).resolves.toBe("contained");
  expect(currentConfigurationGeneration(infraDir)).toBe(G0);
});

it.each(["G0", "G1"] as const)(
  "republishes %s after an interrupted pointer rename",
  async (pointer) => {
    if (pointer === "G1")
      await state({ pointer, progress: { phase: "rendering", committedRevisionId: null } });
    else
      await state({
        pointer,
        committed: true,
        progress: { phase: "restoring" },
        fingerprint: before,
      });
    const path = join(infraDir, "state/ops-agent/traefik/dynamic/generated-routes.yml");
    const expected = readFileSync(path, "utf8");
    writeFileSync(path, "stale");
    coreServices.writeServiceSelectionFile(infraDir, ["obsolete"]);
    await expect(resolve()).resolves.toBe(pointer === "G1" ? "committed" : "contained");
    expect(readFileSync(path, "utf8")).toBe(expected);
    expect(coreServices.readServiceSelectionFile(infraDir)).toContain("api");
  },
);

it("records an unrecorded commit and continues", async () => {
  await state({ pointer: "G1", progress: { phase: "verifying", committedRevisionId: null } });
  await expect(observe()).resolves.toEqual({ from: "commit-recorded", revisionId: G1 });
  await expect(resolve()).resolves.toBe("committed");
  expect(readProgress()).toMatchObject({ committedRevisionId: G1, outcome: "committed" });
  expect(currentConfigurationGeneration(infraDir)).toBe(G1);
});

it("recognises the commit by the revision id derived from the update and the attempt", async () => {
  await state({ pointer: "G1", progress: { phase: "verifying", committedRevisionId: null } });
  expect(G1).toBe(commitRevisionId(U, A1));
  expect(G1).toMatch(/^cfg1_[A-Za-z0-9_-]{43}$/);
  expect(commitRevisionId(U, A2)).not.toBe(G1);
});

it("ends unknown when another generation pinning the same release is current", async () => {
  await state({
    pointer: "G1",
    foreignCommit: true,
    progress: { phase: "verifying", committedRevisionId: null },
  });
  await expect(observe()).rejects.toThrow("another configuration generation is current");
  await expect(resolve()).resolves.toBe("unknown");
  expect(readProgress().message).toMatch(/another configuration generation is current/);
  expect(currentConfigurationGeneration(infraDir)).toBe(G1);
  expect(docker.recreates).toEqual([]);
});

it("restores and ends contained when the migration was killed and the fingerprint is unchanged", async () => {
  await state({
    pointer: "G1",
    progress: { phase: "migrating" },
    leftoverMigration: true,
    fingerprint: before,
  });
  await expect(observe()).resolves.toEqual({ from: "migration" });
  await expect(resolve()).resolves.toBe("contained");
  expect(docker.stopped()).toContain(leftoverMigrationContainer);
  expect(docker.started()).toContain(apiN);
  expect(currentConfigurationGeneration(infraDir)).toBe(G0);
  expect(docker.composeRuns()).toEqual([]);
});

it("decides by the fingerprint when its read fails for two minutes and then reads unchanged", async () => {
  await state({
    pointer: "G1",
    progress: { phase: "migrating" },
    fingerprintFailsForMs: 120_000,
    fingerprint: before,
  });
  await expect(resolve()).resolves.toBe("contained");
  expect(clock.t - T0).toBeGreaterThanOrEqual(120_000);
});

it("ends unknown when the stopped API container does not start again during the restore", async () => {
  await state({ pointer: "G1", progress: { phase: "migrating" }, fingerprint: before });
  startFails(apiN);
  await expect(resolve()).resolves.toBe("unknown");
});

it("continues forward when the killed migration had reached the candidate head", async () => {
  await state({ pointer: "G1", progress: { phase: "migrating" }, fingerprint: atCandidateHead });
  await expect(resolve()).resolves.toBe("committed");
  expect(currentConfigurationGeneration(infraDir)).toBe(G1);
  expect(docker.composeRuns()).toEqual([]);
  expect(docker.recreated()).toEqual(coreServices.selfUpdateServiceOrder([...PINNED]));
});

it("replaces only the services not yet verified after a host reboot during replacement", async () => {
  await state({
    pointer: "G1",
    progress: {
      phase: "replacing",
      services: [
        { id: "data-manager", phase: "verified" },
        { id: "transitous-runner", phase: "verified" },
        { id: "postgis", phase: "verified" },
        { id: "api", phase: "recreate_attempted" },
      ],
    },
  });
  createdByG1(["data-manager", "transitous-runner", "postgis"]);
  await expect(observe()).resolves.toEqual({
    from: "replace",
    pending: ["web", "api"],
  });
  await expect(resolve()).resolves.toBe("committed");
  expect(docker.recreated()).not.toContain("postgis");
  expect(docker.recreated()).toEqual(["web", "api"]);
  const services = readProgress().services as { id: string; phase: string }[];
  expect(services.find((service) => service.id === "postgis")).toMatchObject({
    phase: "verified",
  });
  expect(readProgress()).toMatchObject({ attemptId: A2, fingerprintBefore: before });
});

it("replaces a service recorded verified whose container the committed generation did not create", async () => {
  await state({
    pointer: "G1",
    progress: {
      phase: "replacing",
      services: [
        { id: "data-manager", phase: "verified" },
        { id: "transitous-runner", phase: "verified" },
      ],
    },
  });
  createdByG1(["data-manager"]);
  await expect(observe()).resolves.toEqual({
    from: "replace",
    pending: ["transitous-runner", "web", "api"],
  });
});

it.each(["stopped", "removed"])("finishes retirement after the old agent was %s", async (phase) => {
  await state({
    pointer: "G1",
    progress: { phase: "soaking", services: PINNED.map((id) => ({ id, phase: "verified" })) },
  });
  createdByG1(PINNED);
  const prior = serviceContainer("ops-agent", composeFileOf(G0));
  prior.running = false;
  if (phase === "stopped") docker.containers.push(prior);
  await expect(resolve()).resolves.toBe("committed");
  expect(docker.containers).not.toContain(prior);
  expect(docker.calls.filter((args) => args[0] === "rm" && args.includes(prior.id))).toHaveLength(
    phase === "stopped" ? 1 : 0,
  );
});

it.each([null, "partial"] as const)(
  "only rolls back a failed resumed soak before agent retirement (outcome=%s)",
  async (outcome) => {
    await state({
      pointer: "G1",
      fingerprint: before,
      progress: {
        phase: "soaking",
        outcome,
        services: PINNED.map((id) => ({ id, phase: "verified" })),
      },
    });
    createdByG1(PINNED);
    const api = docker.containers.find((container) => container.serviceId === "api");
    if (!api) throw Error("missing API container");
    api.running = false;
    if (outcome === null) {
      await expect(resolve()).resolves.toBe("rolled_back");
      expect(currentConfigurationGeneration(infraDir)).toBe(G0);
      return;
    }
    await expect(resolve()).resolves.toBe("partial");
    expect(currentConfigurationGeneration(infraDir)).toBe(G1);
    expect(docker.recreates).toEqual([]);
    expect(coreServices.openReleaseUpdate(infraDir)?.reason).toBe("partial");
  },
);

it("soaks the replaced services again after a host reboot during the soak", async () => {
  await state({
    pointer: "G1",
    progress: {
      phase: "soaking",
      services: PINNED.map((id) => ({ id, phase: "verified" })),
    },
  });
  createdByG1(PINNED);
  await expect(observe()).resolves.toEqual({ from: "soak" });
  await expect(resolve()).resolves.toBe("committed");
  expect(docker.recreates).toEqual([]);
  expect(clock.t - T0).toBeGreaterThanOrEqual(60_000);
});

/** Labels the service's container as one another installation created from the committed generation. */
function foreign(serviceId: string): void {
  const container = docker.containers.find(
    (entry) =>
      entry.serviceId === serviceId && entry.labels["com.docker.compose.oneoff"] === "False",
  );
  if (!container) throw Error(`no ${serviceId} container`);
  const other = "/srv/other/infra/docker";
  container.labels["com.docker.compose.project.config_files"] = join(
    other,
    coreServices.CONFIGURATION_GENERATIONS,
    G1,
    coreServices.GENERATED_COMPOSE_FILE,
  );
  container.labels["com.docker.compose.project.working_dir"] =
    coreServices.configurationGenerationBasePath(other, G1);
}

const FOREIGN_WEB = /the service web but was not created from this installation's configuration/;

/** After `compose up --force-recreate` of `trigger`, `swap` replaces another service's container. */
function swapDuring(trigger: string, swap: () => void): void {
  docker.onCall = (args) => {
    if (args[0] === "compose" && args.includes("--force-recreate") && args.at(-1) === trigger) {
      docker.onCall = undefined;
      swap();
    }
  };
}

/** A healthy container of the service as the original generation created it, in place of its own. */
function recreatedFromG0(serviceId: string): void {
  const fresh = generationContainers(composeFileOf(G0)).find(
    (container) => container.serviceId === serviceId,
  );
  if (!fresh) throw Error(`no ${serviceId} in G0`);
  docker.containers = [
    ...docker.containers.filter(
      (container) =>
        container.serviceId !== serviceId ||
        container.labels["com.docker.compose.oneoff"] === "True",
    ),
    {
      ...fresh,
      id: containerIdOf(`${serviceId}@G0-again`),
      startedAt: new Date(clock.t).toISOString(),
    },
  ];
}

it("refuses to resume the soak beside another installation's healthy container, without an effect", async () => {
  await state({
    pointer: "G1",
    progress: { phase: "soaking", services: PINNED.map((id) => ({ id, phase: "verified" })) },
  });
  createdByG1(PINNED);
  foreign("web");
  await expect(observe()).rejects.toThrow(FOREIGN_WEB);
  await expect(resolve()).resolves.toBe("unknown");
  expect(readProgress().message).toMatch(FOREIGN_WEB);
  expect(currentConfigurationGeneration(infraDir)).toBe(G1);
  expect(docker.recreates).toEqual([]);
  expect(docker.stopped()).toEqual([]);
  expect(restores).toEqual([]);
  // The interrupted attempt's records stay for the retry.
  const services = readProgress().services as { id: string; phase: string }[];
  for (const id of PINNED)
    expect(services.find((service) => service.id === id)).toMatchObject({ phase: "verified" });
});

it("replaces again, before the soak resumes, a verified service whose container the commit no longer runs", async () => {
  await state({
    pointer: "G1",
    progress: { phase: "soaking", services: PINNED.map((id) => ({ id, phase: "verified" })) },
  });
  createdByG1(PINNED.filter((id) => id !== "web"));
  // web runs healthy again, but from the original generation.
  await expect(observe()).resolves.toEqual({ from: "replace", pending: ["web"] });
  await expect(resolve()).resolves.toBe("committed");
  // Services the commit did not change keep their older containers.
  expect(docker.recreated()).toEqual(["web"]);
  expect(docker.recreatedFrom(G1)).toEqual(["web"]);
  expect(currentConfigurationGeneration(infraDir)).toBe(G1);
});

it("never soaks into committed a verified service another generation replaced after a resumed migration", async () => {
  await state({
    pointer: "G1",
    interruptedMode: "finish",
    progress: {
      phase: "migrating",
      services: [
        { id: "data-manager", phase: "verified" },
        { id: "transitous-runner", phase: "verified" },
        { id: "web", phase: "verified" },
      ],
    },
    fingerprint: atCandidateHead,
  });
  createdByG1(["data-manager", "transitous-runner", "web"]);
  swapDuring("api", () => recreatedFromG0("data-manager"));
  await expect(resolve()).resolves.toBe("partial");
  expect(docker.recreated()).toEqual(["api"]);
  expect(readProgress()).toMatchObject({ failedService: "data-manager" });
  expect(readProgress().message).toMatch(/data-manager/);
  expect(currentConfigurationGeneration(infraDir)).toBe(G1);
});

it("replaces again a verified service another generation replaced when an interrupted finish resumes its soak", async () => {
  await state({
    pointer: "G1",
    interruptedMode: "finish",
    progress: { phase: "soaking", services: PINNED.map((id) => ({ id, phase: "verified" })) },
  });
  createdByG1(PINNED);
  recreatedFromG0("web");
  await expect(resolve()).resolves.toBe("committed");
  expect(docker.recreated()).toEqual(["web"]);
  expect(docker.recreatedFrom(G1)).toEqual(["web"]);
});

it("refuses to resume an interrupted finish's soak beside another installation's container, without an effect", async () => {
  await state({
    pointer: "G1",
    interruptedMode: "finish",
    progress: { phase: "soaking", services: PINNED.map((id) => ({ id, phase: "verified" })) },
  });
  createdByG1(PINNED);
  foreign("web");
  await expect(resolve()).resolves.toBe("unknown");
  expect(readProgress().message).toMatch(FOREIGN_WEB);
  expect(currentConfigurationGeneration(infraDir)).toBe(G1);
  expect(docker.recreates).toEqual([]);
  expect(docker.stopped()).toEqual([]);
});

it("rolls back the replaced services when it was interrupted while restoring", async () => {
  await state({
    pointer: "G1",
    progress: {
      phase: "restoring",
      services: [{ id: "data-manager", phase: "verified" }],
    },
    fingerprint: before,
  });
  createdByG1(["data-manager"]);
  await expect(observe()).resolves.toEqual({ from: "restore" });
  await expect(resolve()).resolves.toBe("rolled_back");
  expect(currentConfigurationGeneration(infraDir)).toBe(G0);
  expect(docker.recreatedFrom(G0)).toEqual(["data-manager"]);
});

it("rolls back again the service it was rolling back when it was killed", async () => {
  await state({
    pointer: "G0",
    committed: true,
    progress: {
      phase: "rolling_back",
      services: [
        { id: "data-manager", phase: "rolled_back" },
        { id: "api", phase: "rollback_attempted" },
      ],
    },
    fingerprint: before,
  });
  await expect(observe()).resolves.toEqual({ from: "restore" });
  await expect(resolve()).resolves.toBe("rolled_back");
  expect(currentConfigurationGeneration(infraDir)).toBe(G0);
  expect(docker.recreatedFrom(G0)).toEqual(["api"]);
  const services = readProgress().services as { id: string; phase: string }[];
  expect(services.find((service) => service.id === "api")).toMatchObject({
    phase: "rolled_back",
  });
});

it("never ends contained when every service it touched was already rolled back", async () => {
  await state({
    pointer: "G0",
    committed: true,
    progress: {
      phase: "rolling_back",
      services: [{ id: "data-manager", phase: "rolled_back" }],
    },
    fingerprint: before,
  });
  await expect(resolve()).resolves.toBe("rolled_back");
  expect(docker.recreates).toEqual([]);
});

it("ends unknown when a service whose rollback had failed fails again", async () => {
  await state({
    pointer: "G0",
    committed: true,
    progress: {
      phase: "rolling_back",
      services: [
        { id: "data-manager", phase: "rolled_back" },
        { id: "api", phase: "rollback_failed" },
      ],
    },
    fingerprint: before,
  });
  docker.failRecreateFrom(G0, "api");
  await expect(resolve()).resolves.toBe("unknown");
  expect(readProgress().message).toMatch(/could not be rolled back/);
});

it("ends rolled_back when a service whose rollback had failed is rolled back on the retry", async () => {
  await state({
    pointer: "G0",
    committed: true,
    progress: {
      phase: "rolling_back",
      services: [{ id: "api", phase: "rollback_failed" }],
    },
    fingerprint: before,
  });
  await expect(resolve()).resolves.toBe("rolled_back");
  expect(docker.recreatedFrom(G0)).toEqual(["api"]);
});

it("ends unknown without any effect when the interrupted attempt's progress is unreadable", async () => {
  await state({ pointer: "G0", progress: null });
  const directory = coreServices.releaseUpdateDirectory(infraDir, U);
  writeFileSync(join(directory, "progress.json"), "{ not json", { mode: 0o644 });
  const generations = generationIds();
  await expect(resolve()).resolves.toBe("unknown");
  // The unreadable bytes are kept beside the new progress for the operator.
  const kept = join(directory, `progress.unreadable-${A2}.json`);
  expect(readFileSync(kept, "utf8")).toBe("{ not json");
  expect(statSync(kept).mode & 0o777).toBe(0o600);
  expect(readProgress()).toMatchObject({ attemptId: A2, outcome: "unknown" });
  expect(readProgress().message).toMatch(/progress is unreadable/);
  expect(generationIds()).toEqual(generations);
  expect(currentConfigurationGeneration(infraDir)).toBe(G0);
  expect(docker.recreates).toEqual([]);
  expect(docker.composeRuns()).toEqual([]);
});

it("starts from verify only when no progress exists", async () => {
  await state({ pointer: "G0", progress: null });
  expect(readStoredProgress()).toBeNull();
  await expect(resolve()).resolves.toBe("committed");
  expect(generationIds()).toContain(commitRevisionId(U, A2));
});

it("continues an interrupted finish with the services it had not verified", async () => {
  await state({
    pointer: "G1",
    interruptedMode: "finish",
    progress: {
      phase: "replacing",
      services: [
        { id: "data-manager", phase: "verified" },
        { id: "transitous-runner", phase: "verified" },
        { id: "web", phase: "verified" },
        { id: "api", phase: "recreate_attempted" },
      ],
    },
  });
  createdByG1(["data-manager", "transitous-runner", "web"]);
  await expect(resolve()).resolves.toBe("committed");
  expect(docker.recreated()).toEqual(["api"]);
  expect(currentConfigurationGeneration(infraDir)).toBe(G1);
});

it("makes the committed generation current again for a finish interrupted before it moved the pointer", async () => {
  await state({
    pointer: "G0",
    committed: true,
    interruptedMode: "finish",
    progress: { phase: "finishing" },
  });
  await expect(resolve()).resolves.toBe("committed");
  expect(currentConfigurationGeneration(infraDir)).toBe(G1);
});

it("keeps the committed generation when an interrupted finish fails again", async () => {
  await state({
    pointer: "G1",
    interruptedMode: "finish",
    progress: { phase: "replacing", services: [{ id: "api", phase: "recreate_attempted" }] },
  });
  docker.unhealthyAfterRecreate("api");
  await expect(resolve()).resolves.toBe("partial");
  expect(currentConfigurationGeneration(infraDir)).toBe(G1);
  expect(docker.recreatedFrom(G0)).toEqual([]);
});

it("ends unknown when the progress belongs to another attempt than the interrupted one", async () => {
  await state({ pointer: "G0", progress: null });
  new ProgressWriter(
    infraDir,
    { ...interrupted, attemptId: "0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9" },
    testClock,
  ).record({ phase: "verifying" });
  await expect(resolve()).resolves.toBe("unknown");
  expect(readProgress().message).toMatch(/another attempt/);
  expect(docker.recreates).toEqual([]);
  expect(currentConfigurationGeneration(infraDir)).toBe(G0);
});

it("observes an interrupted revert's first step not yet done", async () => {
  await state({ pointer: "G0", interruptedMode: "revert", progress: { phase: "revert-restore" } });
  await expect(observe()).resolves.toEqual({ from: "revert-step", step: 3 });
});

it("observes step 1 for an interrupted revert that left only the apply's progress", async () => {
  await state({ pointer: "G1", progress: { phase: "soaking" } });
  // A revert after the apply, killed before its first record: the progress is still the apply's.
  interrupted = {
    ...interrupted,
    attemptId: "0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9",
    mode: "revert",
  };
  await expect(observe()).resolves.toEqual({ from: "revert-step", step: 1 });
});

it("keeps the outcome the interrupted attempt already recorded", async () => {
  await state({ pointer: "G0", progress: { phase: "verifying" } });
  new ProgressWriter(infraDir, interrupted, testClock).record({
    outcome: "contained",
    message: "Image x is not on the host",
  });
  await expect(resolve()).resolves.toBe("contained");
  expect(docker.recreates).toEqual([]);
});

it("refuses a second start of the same resolve attempt", async () => {
  await state({ pointer: "G0", progress: null });
  await resolve();
  await expect(resolve()).rejects.toThrow("Release helper already started");
});
