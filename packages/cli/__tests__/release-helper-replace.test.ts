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

type Fault = "restart" | "probe" | "stopped" | "start-period-probe";

async function soak(options: { fault: Fault }) {
  const api = docker.containers.find((container) => container.serviceId === "api");
  if (!api) throw Error("no api container");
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
    progress: new ProgressWriter(infraDir, attempt, testClock),
    signal: new AbortController().signal,
    clock: testClock,
  });
  return { ...result, elapsed: clock.t - T0 };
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
