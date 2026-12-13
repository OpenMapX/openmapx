import { realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ReleaseAttemptRecord } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AttemptLease } from "../src/release-helper/attempt";
import { ProgressWriter } from "../src/release-helper/progress";
import {
  affectedServices,
  RELEASE_SOAK_MS,
  replaceServices,
  soakServices,
} from "../src/release-helper/replace";
import { clock, docker, generationContainers, testClock } from "./helpers/release-helper-docker";
import {
  commitGeneration,
  editService,
  emptyInstance,
  releaseWith,
} from "./helpers/release-helper-instance";

vi.mock("execa", async (original) => ({
  ...(await original<typeof import("execa")>()),
  execa: vi.fn((await import("./helpers/release-helper-docker")).fakeExeca),
}));

const T0 = 1_800_000_000_000;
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
const attempt: ReleaseAttemptRecord = {
  version: 1,
  updateId: "3d0f7c2e-5b8a-4e1f-9c6d-2a7b8e9f0a1b",
  attemptId: "8a2b4c6d-1e3f-4a5b-8c7d-9e0f1a2b3c4d",
  mode: "apply",
  leaseId: `lease1_${"a".repeat(32)}`,
  leaseChild: null,
  deadlineAt: new Date(T0 + 24 * 3_600_000).toISOString(),
  launchedBy: "host-cli",
  launcherContainerId: "c".repeat(64),
};
const lease: AttemptLease = {
  forward() {},
  restoring() {},
  async settle() {},
};

let rootDir: string;
let infraDir: string;
let G0: string;
let G1: string;

const composeFileOf = (revisionId: string) =>
  realpathSync(coreServices.configurationGenerationComposeFile(infraDir, revisionId));

beforeEach(async () => {
  docker.reset();
  clock.t = T0;
  rootDir = emptyInstance();
  roots.push(rootDir);
  infraDir = join(rootDir, "infra", "docker");
  G0 = await commitGeneration(rootDir, current);
  docker.containers = generationContainers(composeFileOf(G0));
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function replace(serviceIds: readonly string[]) {
  G1 = await commitGeneration(rootDir, next, [
    ...coreServices.DEFAULT_SELECTED_SERVICE_IDS,
    "martin",
  ]);
  return replaceServices({
    infraDir,
    revisionId: G1,
    serviceIds,
    lease,
    progress: new ProgressWriter(infraDir, attempt, testClock),
    signal: new AbortController().signal,
    clock: testClock,
  });
}

type Fault = "restart" | "probe" | "stopped" | "start-period-probe" | "replaced";

const containerIdsOf = (serviceIds: readonly string[]) =>
  Object.fromEntries(
    serviceIds.map((id) => [
      id,
      docker.containers.find((container) => container.serviceId === id)?.id ?? "",
    ]),
  );

async function soak(options: { fault: Fault; beforePoll?: () => void }) {
  const api = docker.containers.find((container) => container.serviceId === "api");
  if (!api) throw Error("no api container");
  const containerIds = containerIdsOf(["api", "postgis"]);
  if (options.fault === "replaced") api.id = "e".repeat(64);
  const verifiedAt = new Date(T0).toISOString();
  if (options.fault === "start-period-probe")
    api.healthLog = [
      { Start: new Date(T0 - 20_000).toISOString(), ExitCode: 1 },
      { Start: new Date(T0 - 5_000).toISOString(), ExitCode: 0 },
    ];
  let inspections = 0;
  docker.onCall = (args) => {
    if (args[0] !== "container" || args[1] !== "inspect" || ++inspections !== 2) return;
    if (options.fault === "restart") api.restartCount = 1;
    if (options.fault === "stopped") api.running = false;
    if (options.fault === "probe")
      api.healthLog = [{ Start: new Date(clock.t + 1).toISOString(), ExitCode: 1 }];
  };
  const result = await soakServices({
    infraDir,
    serviceIds: ["api", "postgis"],
    verifiedAt: { api: verifiedAt, postgis: verifiedAt },
    restartCounts: { api: 0, postgis: 0 },
    containerIds,
    beforePoll: options.beforePoll ?? (() => undefined),
    progress: new ProgressWriter(infraDir, attempt, testClock),
    signal: new AbortController().signal,
    clock: testClock,
  });
  return { ...result, elapsed: clock.t - T0 };
}

/** A lease that refuses forward work from its `refuseFrom`th check on. */
function refusingLease(refuseFrom: number): AttemptLease {
  let checks = 0;
  return {
    forward() {
      checks += 1;
      if (checks >= refuseFrom) throw Error("The release helper may not begin forward work");
    },
    restoring() {},
    async settle() {},
  };
}

it("replaces in self-update order with the agent last", async () => {
  const result = await replace(["api", "web", "postgis", "ops-agent", "martin"]);
  expect(docker.recreated()).toEqual(["martin", "postgis", "web", "api", "ops-agent"]);
  expect(result).toMatchObject({
    replaced: ["martin", "postgis", "web", "api", "ops-agent"],
    failed: null,
  });
  expect(docker.recreatedFrom(G1)).toEqual(docker.recreated());
  expect(Object.keys(result.verifiedAt).sort()).toEqual(
    ["api", "martin", "ops-agent", "postgis", "web"].sort(),
  );
});

it("stops at the first service that does not become healthy", async () => {
  docker.unhealthyAfterRecreate("postgis");
  const progress = new ProgressWriter(infraDir, attempt, testClock);
  G1 = await commitGeneration(rootDir, next);
  const result = await replaceServices({
    infraDir,
    revisionId: G1,
    serviceIds: ["api", "postgis", "web"],
    lease,
    progress,
    signal: new AbortController().signal,
    clock: testClock,
  });
  expect(result).toMatchObject({ replaced: [], failed: "postgis" });
  expect(docker.recreated()).toEqual(["postgis"]);
  expect(progress.current.services).toEqual([
    expect.objectContaining({ id: "postgis", phase: "recreate_attempted" }),
  ]);
});

it("includes services whose definition changed and services held only when their definition changed", async () => {
  editService(rootDir, "traefik", (manifest) => {
    manifest.container.environment = {
      ...(manifest.container.environment as Record<string, string>),
      TRAEFIK_CHANGED: "1",
    };
  });
  G1 = await commitGeneration(rootDir, next);
  const affected = await affectedServices(infraDir, G1);
  expect(affected).toEqual(expect.arrayContaining(["traefik"])); // config hash differs
  expect(affected).toEqual(expect.arrayContaining(["api", "web", "data-manager", "ops-agent"]));
  expect(affected).not.toContain("redis");
  expect(affected).not.toContain("postgis");
  expect(affected).toEqual(coreServices.selfUpdateServiceOrder(affected));
});

it("does not blame a service when the forward deadline passes or a cancel arrives during its recreate", async () => {
  G1 = await commitGeneration(rootDir, next);
  const progress = new ProgressWriter(infraDir, attempt, testClock);
  await expect(
    replaceServices({
      infraDir,
      revisionId: G1,
      serviceIds: ["web"],
      lease: refusingLease(2),
      progress,
      signal: new AbortController().signal,
      clock: testClock,
    }),
  ).rejects.toThrow(/^The attempt was stopped while web was replaced: /);
  const cancel = new AbortController();
  let checks = 0;
  await expect(
    replaceServices({
      infraDir,
      revisionId: G1,
      serviceIds: ["web"],
      lease: {
        ...lease,
        forward() {
          checks += 1;
          if (checks === 2) cancel.abort();
        },
      },
      progress,
      signal: cancel.signal,
      clock: testClock,
    }),
  ).rejects.toThrow(/^The attempt was stopped while web was replaced/);
  expect(progress.current.failedService).toBeNull();
  expect(docker.recreated()).toEqual([]);
});

/** Labels the redis container as created from a generation under the installation `infra`. */
function redisFrom(infra: string, revisionId: string): void {
  const redis = docker.containers.find((container) => container.serviceId === "redis");
  if (!redis) throw Error("no redis container");
  const generation = join(infra, coreServices.CONFIGURATION_GENERATIONS, revisionId);
  redis.labels["com.docker.compose.project.config_files"] = join(
    generation,
    coreServices.GENERATED_COMPOSE_FILE,
  );
  redis.labels["com.docker.compose.project.working_dir"] =
    coreServices.configurationGenerationBasePath(infra, revisionId);
}

it("includes an enabled service whose container's drift cannot be read", async () => {
  // A generation of this installation that is no longer retained.
  redisFrom(realpathSync(infraDir), `cfg1_${"P".repeat(43)}`);
  G1 = await commitGeneration(rootDir, next);
  expect(await affectedServices(infraDir, G1)).toContain("redis");
});

it("refuses to choose the services to replace beside a container another installation created", async () => {
  redisFrom("/srv/other/infra/docker", G0);
  G1 = await commitGeneration(rootDir, next);
  await expect(affectedServices(infraDir, G1)).rejects.toThrow(
    /the service redis but was not created from this installation's configuration/,
  );
  expect(docker.recreated()).toEqual([]);
});

it("leaves out a release-pinned service the generation does not enable", async () => {
  G1 = await commitGeneration(
    rootDir,
    next,
    coreServices.DEFAULT_SELECTED_SERVICE_IDS.filter((id) => id !== "data-manager"),
  );
  const enabled = coreServices.readAppliedComposeServiceIds(infraDir, G1);
  const affected = await affectedServices(infraDir, G1);
  for (const id of coreServices.RELEASE_PINNED_SERVICE_IDS)
    expect(affected.includes(id)).toBe(enabled.includes(id));
  expect(enabled).not.toContain("data-manager");
  expect(affected).not.toContain("data-manager");
});

it("fails the soak when another container replaced the verified one", async () => {
  expect(await soak({ fault: "replaced" })).toMatchObject({ failed: "api" });
});

it("checks the forward deadline at every soak poll", async () => {
  let polls = 0;
  await expect(
    soak({
      fault: "start-period-probe",
      beforePoll: () => {
        polls += 1;
        if (polls === 3) throw Error("The release helper may not begin forward work");
      },
    }),
  ).rejects.toThrow("may not begin forward work");
  expect(polls).toBe(3);
});

it("fails the soak on a restart, a failed probe after verification and a stopped container", async () => {
  for (const fault of ["restart", "probe", "stopped"] as const) {
    docker.containers = generationContainers(composeFileOf(G0));
    clock.t = T0;
    expect((await soak({ fault })).failed).toBe("api");
  }
});

it("ignores probe failures logged before the service was verified healthy", async () => {
  const result = await soak({ fault: "start-period-probe" });
  expect(result.failed).toBeNull();
  expect(result.elapsed).toBeGreaterThanOrEqual(RELEASE_SOAK_MS);
});
