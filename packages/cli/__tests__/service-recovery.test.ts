import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as control from "@openmapx/core/build-artifacts";
import { services } from "@openmapx/core/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { heldTargets } from "../../core/src/build-artifacts/__fixtures__/held-targets";
import { recoverDueServices, type WatchdogReceipts } from "../src/lib/service-recovery";

vi.mock("../src/lib/docker", async (original) => ({
  ...(await original<typeof import("../src/lib/docker")>()),
  dockerDaemonReachable: vi.fn(async () => true),
}));

const PHOTON = "a".repeat(64);
const OTP = "b".repeat(64);
const API = "c".repeat(64);
const SIDEKIQ = "d".repeat(64);
const START = new Date("2026-12-01T00:00:00.000Z");

interface Container {
  service: string;
  state: string;
  health?: string;
}

/** Docker as the host sees this Compose project, recording every call. */
function dockerDouble(containers: Record<string, Container>) {
  const calls: string[][] = [];
  const restarts: string[] = [];
  /** Runs once before the next inspect of a single container, i.e. under the lease. */
  let beforeReinspect: (() => void) | undefined;
  const line = (id: string) => {
    const c = containers[id];
    if (!c)
      throw Object.assign(Error(`Error: No such container: ${id}`), {
        stderr: "No such container",
      });
    return JSON.stringify({
      Id: id,
      State: { Status: c.state, ...(c.health ? { Health: { Status: c.health } } : {}) },
      Config: {
        Labels: {
          "com.docker.compose.project": "openmapx",
          "com.docker.compose.service": c.service,
          "com.docker.compose.oneoff": "False",
        },
      },
    });
  };
  const docker = vi.fn(async (args: string[]) => {
    calls.push(args);
    const [object, verb] = args;
    if (object !== "container") throw Error(`unexpected docker ${args.join(" ")}`);
    if (verb === "ls") {
      expect(args).toEqual(
        expect.arrayContaining([
          "label=com.docker.compose.project=openmapx",
          "label=com.docker.compose.oneoff=False",
        ]),
      );
      return Object.keys(containers).join("\n");
    }
    if (verb === "inspect") {
      const ids = args.slice(args.indexOf("--format") + 2);
      if (ids.length === 1 && beforeReinspect) {
        beforeReinspect();
        beforeReinspect = undefined;
      }
      return ids.map(line).join("\n");
    }
    if (verb === "restart") {
      const id = args[2] as string;
      restarts.push(id);
      const c = containers[id];
      if (!c) throw Error("No such container");
      Object.assign(c, { state: "running", health: "starting" });
      return id;
    }
    throw Error(`unexpected docker ${args.join(" ")}`);
  });
  return {
    docker,
    calls,
    restarts,
    containers,
    stopBeforeEffect(id: string) {
      beforeReinspect = () => {
        const c = containers[id];
        if (c) Object.assign(c, { state: "exited", health: undefined });
      };
    },
  };
}

interface Row {
  id: string;
  service: string;
  containerId: string;
  status: "running" | "succeeded" | "failed";
  exhausted?: boolean;
}

/** The receipts in `public.admin_job` as the API reads them. */
function receiptsDouble() {
  const rows: Row[] = [];
  const state = { down: false };
  const guard = () => {
    if (state.down) throw Error("Could not record the watchdog restart in the database");
  };
  const receipts: WatchdogReceipts = {
    async settleInterrupted() {
      guard();
      for (const row of rows) if (row.status === "running") row.status = "failed";
    },
    async begin(service, containerId) {
      guard();
      const id = randomUUID();
      rows.push({ id, service, containerId, status: "running" });
      return id;
    },
    async settle(id, ok) {
      guard();
      const row = rows.find((candidate) => candidate.id === id);
      if (row?.status === "running") row.status = ok ? "succeeded" : "failed";
    },
    async markExhausted(service, exhausted) {
      guard();
      const newest = rows.filter((row) => row.service === service).at(-1);
      if (newest) newest.exhausted = exhausted;
    },
  };
  return { receipts, rows, state };
}

let root: string;
let infraDir: string;
let minute: number;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-recovery-"));
  infraDir = join(root, "infra/docker");
  mkdirSync(join(infraDir, "state"), { recursive: true });
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: []\n");
  writeFileSync(join(infraDir, ".env"), "", { mode: 0o600 });
  vi.stubEnv("OPENMAPX_ROOT_DIR", root);
  minute = 0;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const SELECTED = [
  { id: "photon", dependsOn: [] },
  { id: "otp", dependsOn: [] },
  { id: "api", dependsOn: [] },
  { id: "dawarich-app", dependsOn: [] },
  { id: "dawarich-sidekiq", dependsOn: ["dawarich-app"] },
];

function setup(containers: Record<string, Container>, selected = SELECTED) {
  const docker = dockerDouble(containers);
  const db = receiptsDouble();
  const deps = {
    docker: docker.docker,
    receipts: db.receipts,
    services: async () => selected,
    now: () => new Date(START.getTime() + minute * 60_000),
  };
  /** One timer run per minute. */
  const run = async (times = 1) => {
    let result: Awaited<ReturnType<typeof recoverDueServices>> = [];
    for (let i = 0; i < times; i++) {
      result = await recoverDueServices(root, deps);
      minute += 1;
    }
    return result;
  };
  return { ...docker, ...db, deps, run };
}

const healthy = (service: string): Container => ({ service, state: "running", health: "healthy" });
const unhealthy = (service: string): Container => ({
  service,
  state: "running",
  health: "unhealthy",
});

/** Three unhealthy readings after a healthy one: the photon container is due. */
async function due(s: ReturnType<typeof setup>, id = PHOTON) {
  const container = s.containers[id] as Container;
  Object.assign(container, { health: "healthy", state: "running" });
  await s.run();
  Object.assign(container, { health: "unhealthy" });
  await s.run(2);
}

async function holdLease(targets: string[], kind: string) {
  const owner = {
    executor: "ops-agent" as const,
    principal: "api" as const,
    executionId: `job1_${randomUUID().replaceAll("-", "")}`,
    operationKey: `opk1_${randomUUID().replaceAll("-", "")}`,
    operationFingerprint: "a".repeat(64),
    fingerprint: "b".repeat(64),
    deadlineAt: Date.now() + 60_000,
  };
  const backend = control.localLeaseBackend(
    control.openLeaseStore({ directory: control.leaseStoreDirectory(infraDir), purpose: "test" }),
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

describe("openmapx services recover-due", () => {
  it("restarts the exact container after three unhealthy readings and records the attempt first", async () => {
    const s = setup({ [PHOTON]: healthy("photon"), [OTP]: healthy("otp") });
    await s.run();
    s.containers[PHOTON] = unhealthy("photon");
    await s.run(2);
    expect(s.restarts).toEqual([]);
    expect(await s.run()).toEqual(["photon"]);
    expect(s.restarts).toEqual([PHOTON]);
    expect(s.rows).toEqual([
      expect.objectContaining({ service: "photon", containerId: PHOTON, status: "succeeded" }),
    ]);
    // The receipt existed before the effect.
    const begin = vi.spyOn(s.receipts, "begin");
    s.containers[PHOTON] = unhealthy("photon");
    await s.run(2);
    expect(begin).not.toHaveBeenCalled();
    await s.run();
    expect(s.docker.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
      begin.mock.invocationCallOrder[0] as number,
    );
    expect(s.restarts).toEqual([PHOTON, PHOTON]);
    expect(s.calls.filter((args) => args[1] === "start")).toEqual([]);
  });

  it("leaves an intentionally stopped container stopped", async () => {
    const s = setup({ [PHOTON]: healthy("photon") });
    await s.run();
    s.containers[PHOTON] = { service: "photon", state: "exited" };
    await s.run(10);
    expect(s.restarts).toEqual([]);
    expect(s.rows).toEqual([]);
  });

  it("leaves a container alone that stops between the decision and the effect", async () => {
    const s = setup({ [PHOTON]: healthy("photon"), [OTP]: healthy("otp") });
    await s.run();
    s.containers[PHOTON] = unhealthy("photon");
    await s.run(2);
    s.stopBeforeEffect(PHOTON);
    expect(await s.run()).toEqual([]);
    expect(s.restarts).toEqual([]);
    expect(s.rows).toEqual([]);
    expect(s.containers[PHOTON]?.state).toBe("exited");
    expect(heldTargets(infraDir)).toEqual([]);
  });

  it("refuses a fourth attempt within the hour, gives up and records the exhaustion", async () => {
    const s = setup({ [PHOTON]: healthy("photon") });
    await s.run();
    s.containers[PHOTON] = unhealthy("photon");
    for (let attempt = 1; attempt <= 3; attempt++) {
      s.containers[PHOTON] = unhealthy("photon");
      await s.run(3);
      expect(s.restarts).toHaveLength(attempt);
    }
    s.containers[PHOTON] = unhealthy("photon");
    await s.run(20);
    expect(s.restarts).toHaveLength(3);
    expect(s.rows.at(-1)).toMatchObject({ exhausted: true });
    // Exhaustion holds after the hour, and ten good readings end it.
    minute += 60;
    await s.run(3);
    expect(s.restarts).toHaveLength(3);
    s.containers[PHOTON] = healthy("photon");
    await s.run(9);
    expect(s.rows.at(-1)).toMatchObject({ exhausted: true });
    await s.run();
    expect(s.rows.at(-1)).toMatchObject({ exhausted: false });
  });

  it("ends the exhaustion when the deployment turns the watchdog off", async () => {
    const s = setup({ [PHOTON]: healthy("photon") });
    await s.run();
    for (let attempt = 0; attempt <= 3; attempt++) {
      s.containers[PHOTON] = unhealthy("photon");
      await s.run(3);
    }
    expect(s.rows.at(-1)).toMatchObject({ exhausted: true });
    writeFileSync(join(infraDir, ".env"), "OPERATIONS_WATCHDOG=false\n", { mode: 0o600 });
    await s.run();
    expect(s.rows.at(-1)).toMatchObject({ exhausted: false });
  });

  it("counts an attempt whose run died and settles its receipt as failed", async () => {
    const s = setup({ [PHOTON]: healthy("photon") });
    await due(s);
    // The run dies during the restart, before it can record the outcome.
    const restart = s.docker.getMockImplementation() as (args: string[]) => Promise<string>;
    s.docker.mockImplementation(async (args) => {
      if (args[1] !== "restart") return restart(args);
      s.state.down = true;
      throw Object.assign(Error("killed"), { signal: "SIGKILL" });
    });
    await expect(s.run()).rejects.toThrow("killed");
    s.docker.mockImplementation(restart);
    s.state.down = false;
    expect(s.rows).toEqual([expect.objectContaining({ status: "running" })]);
    await s.run();
    expect(s.rows).toEqual([expect.objectContaining({ status: "failed" })]);
    // Its lease stays held with an unknown outcome, as for any interrupted host effect.
    expect(heldTargets(infraDir)).toEqual(["photon"]);
  });

  it("counts an attempt whose restart failed", async () => {
    const s = setup({ [PHOTON]: healthy("photon") });
    await due(s);
    const restart = s.docker.getMockImplementation() as (args: string[]) => Promise<string>;
    s.docker.mockImplementation(async (args) => {
      if (args[1] === "restart") throw Error("restart failed");
      return restart(args);
    });
    await expect(s.run()).rejects.toThrow("restart failed");
    s.docker.mockImplementation(restart);
    expect(s.rows).toEqual([expect.objectContaining({ status: "failed" })]);
    for (let attempt = 0; attempt < 3; attempt++) {
      s.containers[PHOTON] = unhealthy("photon");
      await s.run(3);
    }
    expect(s.rows).toHaveLength(3);
    expect(heldTargets(infraDir)).toEqual([]);
  });

  it("never restarts a container that was never healthy or one that replaced it", async () => {
    const s = setup({ [OTP]: unhealthy("otp"), [PHOTON]: healthy("photon") });
    await s.run(10);
    delete s.containers[PHOTON];
    s.containers["e".repeat(64)] = unhealthy("photon");
    await s.run(10);
    expect(s.restarts).toEqual([]);
  });

  it("never restarts a core service or one outside the selection", async () => {
    const s = setup(
      { [API]: healthy("api"), [OTP]: healthy("otp") },
      SELECTED.filter(({ id }) => id !== "otp"),
    );
    await s.run();
    s.containers[API] = unhealthy("api");
    s.containers[OTP] = unhealthy("otp");
    await s.run(10);
    expect(s.restarts).toEqual([]);
  });

  it("waits while the deployment turns the watchdog off", async () => {
    const s = setup({ [PHOTON]: healthy("photon") });
    writeFileSync(join(infraDir, ".env"), "OPERATIONS_WATCHDOG=false\n", { mode: 0o600 });
    await due(s);
    await s.run(5);
    expect(s.restarts).toEqual([]);
    writeFileSync(join(infraDir, ".env"), "OPERATIONS_WATCHDOG=1\n", { mode: 0o600 });
    await s.run();
    expect(s.restarts).toEqual([PHOTON]);
    writeFileSync(join(infraDir, ".env"), "OPERATIONS_WATCHDOG=maybe\n", { mode: 0o600 });
    await expect(s.run()).rejects.toThrow("OPERATIONS_WATCHDOG");
  });

  it.each([
    ["the service", ["photon"], "services.stop"],
    ["a dependency", ["dawarich-app"], "services.restart"],
  ])("leaves a service alone while a lease holds %s", async (_label, targets, kind) => {
    const id = targets[0] === "photon" ? PHOTON : SIDEKIQ;
    const service = targets[0] === "photon" ? "photon" : "dawarich-sidekiq";
    const s = setup({ [id]: healthy(service) });
    const release = await holdLease(targets, kind);
    try {
      await due(s, id);
      await s.run(3);
      expect(s.restarts).toEqual([]);
    } finally {
      await release();
    }
    await s.run();
    expect(s.restarts).toEqual([id]);
  });

  it.each(["release.apply", "backup.restore", "backup.restore-instance", "backup.create"])(
    "skips the whole run under a %s lease",
    async (kind) => {
      const s = setup({ [PHOTON]: healthy("photon") });
      await due(s);
      const release = await holdLease(["postgis"], kind);
      try {
        const before = s.calls.length;
        expect(await s.run(3)).toBe("busy");
        expect(s.calls).toHaveLength(before);
      } finally {
        await release();
      }
    },
  );

  it("skips the whole run while a restore is in progress", async () => {
    const s = setup({ [PHOTON]: healthy("photon") });
    await due(s);
    writeFileSync(
      join(infraDir, services.RESTORE_INSTANCE_STATE_FILE),
      JSON.stringify({ version: 1, completedAt: null }),
      { mode: 0o600 },
    );
    const before = s.calls.length;
    expect(await s.run(3)).toBe("busy");
    expect(s.calls).toHaveLength(before);
  });

  it("lets one of two competing runs act", async () => {
    const s = setup({ [PHOTON]: healthy("photon") });
    await due(s);
    const results = await Promise.all([
      recoverDueServices(root, s.deps),
      recoverDueServices(root, s.deps),
    ]);
    expect(results).toContain("busy");
    expect(s.restarts).toEqual([PHOTON]);
  });

  it("restarts nothing while the database cannot record the attempt, but still counts it", async () => {
    const s = setup({ [PHOTON]: healthy("photon") });
    await due(s);
    s.state.down = true;
    await s.run();
    expect(s.restarts).toEqual([]);
    s.state.down = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      s.containers[PHOTON] = unhealthy("photon");
      await s.run(3);
    }
    // The attempt without a receipt used one of the three.
    expect(s.restarts).toEqual([PHOTON, PHOTON]);
  });

  it("keeps its state in one private file", async () => {
    const s = setup({ [PHOTON]: healthy("photon") });
    await s.run();
    const state = JSON.parse(readFileSync(join(infraDir, "state/service-recovery.json"), "utf8"));
    expect(state).toMatchObject({
      version: 1,
      open: false,
      services: { photon: { containerId: PHOTON, everHealthy: true, attempts: [] } },
    });
  });
});
