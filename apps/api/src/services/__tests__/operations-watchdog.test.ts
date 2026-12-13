import type { AttentionInput } from "@openmapx/core/api-contracts";
import { describe, expect, it, vi } from "vitest";
import type { InspectRead } from "../agent-read-cache";
import type { StoredObservation } from "../attention-observations";
import { createServiceProbe, type ServiceProbeInput } from "../operations-probes/service-probes";
import { runOperationsSweep } from "../operations-sweep";
import {
  countWatchdogRestarts,
  createWatchdogHooks,
  defaultHostBusy,
  refusedAsBusy,
  WATCHDOG_BUDGET,
  WATCHDOG_EXCLUDED_SERVICE_IDS,
  WATCHDOG_HOOK_PREFIXES,
  WATCHDOG_WINDOW_MS,
  type WatchdogCandidate,
  type WatchdogDeps,
  watchdogRefusal,
  watchdogRestartStillWanted,
} from "../operations-watchdog";
import { memoryStore, projectionWith } from "./sweep-harness";

const NOW = new Date("2026-12-01T00:00:00.000Z");

describe("watchdogRefusal", () => {
  const healthyBefore: StoredObservation = {
    key: "service-unhealthy:photon",
    badCount: 3,
    goodCount: 0,
    since: NOW,
    data: { containerId: "c1", everHealthy: true },
  };
  const candidate: WatchdogCandidate = {
    serviceId: "photon",
    enabled: true,
    state: "running",
    health: "unhealthy",
    containerId: "c1",
    dependencyLeased: false,
    restart: { available: true, execution: "direct" },
  };
  const context = {
    settingOn: true,
    paused: false,
    unhealthy: healthyBefore,
    unhealthyItemOpen: true,
    exhaustedOpen: false,
    activeRestart: false,
    restartsInWindow: 0,
  };

  it("restarts an eligible service", () => expect(watchdogRefusal(candidate, context)).toBeNull());

  it.each([
    ["setting-off", {}, { settingOn: false }],
    ["paused", {}, { paused: true }],
    ["not-enabled", { enabled: false }, {}],
    ["excluded", { serviceId: "ops-agent" }, {}],
    ["excluded", { serviceId: "api" }, {}],
    ["excluded", { serviceId: "traefik" }, {}],
    ["excluded", { serviceId: "data-manager" }, {}],
    ["excluded", { serviceId: "postgis" }, {}],
    ["excluded", { serviceId: "redis" }, {}],
    ["restart-not-direct", { restart: { available: true, execution: "workflow" } }, {}],
    ["restart-not-direct", { restart: { available: false, execution: "direct" } }, {}],
    ["leased", { leasedUntil: "2999-01-01T00:00:00Z" }, {}],
    ["leased", { leasedUntil: "2000-01-01T00:00:00Z" }, {}],
    ["leased", { dependencyLeased: true }, {}],
    ["restart-active", {}, { activeRestart: true }],
    ["exhausted", {}, { exhaustedOpen: true }],
    ["not-raised", {}, { unhealthyItemOpen: false }],
    ["not-unhealthy", { state: "restarting", health: undefined }, {}],
    ["not-unhealthy", { health: "healthy" }, {}],
    ["too-soon", {}, { unhealthy: { ...healthyBefore, badCount: 1 } }],
    ["too-soon", {}, { unhealthy: null }],
    [
      "never-healthy",
      {},
      { unhealthy: { ...healthyBefore, data: { containerId: "c1", everHealthy: false } } },
    ],
    ["never-healthy", { containerId: "c2" }, {}],
    ["never-healthy", { containerId: undefined }, {}],
    ["budget-spent", {}, { restartsInWindow: 3 }],
  ] as const)("refuses as %s", (reason, over, ctx) =>
    expect(watchdogRefusal({ ...candidate, ...over }, { ...context, ...ctx })).toBe(reason),
  );

  it("checks in the stated order", () => {
    expect(
      watchdogRefusal(
        { ...candidate, serviceId: "api", enabled: false },
        { ...context, paused: true, settingOn: false },
      ),
    ).toBe("setting-off");
    expect(
      watchdogRefusal(
        { ...candidate, serviceId: "redis", leasedUntil: "2999-01-01T00:00:00Z" },
        { ...context, restartsInWindow: 3 },
      ),
    ).toBe("excluded");
    expect(
      watchdogRefusal(candidate, {
        ...context,
        unhealthy: { ...healthyBefore, badCount: 1 },
        restartsInWindow: 3,
      }),
    ).toBe("too-soon");
  });

  it("excludes the control plane and the services the instance cannot run without", () => {
    expect([...WATCHDOG_EXCLUDED_SERVICE_IDS].sort()).toEqual(
      ["api", "data-manager", "ops-agent", "postgis", "redis", "traefik"].sort(),
    );
  });
});

describe("refusedAsBusy", () => {
  it("recognises an agent busy refusal in a job's protocol", () => {
    expect(
      refusedAsBusy({ operations: projectionWith({ phase: "refused", errorClass: "busy" }) }),
    ).toBe(true);
    expect(
      refusedAsBusy({ operations: projectionWith({ phase: "terminal", errorClass: "runtime" }) }),
    ).toBe(false);
    expect(
      refusedAsBusy({ operations: projectionWith({ phase: "refused", errorClass: "validation" }) }),
    ).toBe(false);
    expect(refusedAsBusy({})).toBe(false);
    expect(refusedAsBusy(null)).toBe(false);
    expect(refusedAsBusy({ operations: { version: 2 } })).toBe(false);
  });

  it("counts every started job but a busy refusal", () => {
    const busy = { operations: projectionWith({ phase: "refused", errorClass: "busy" }) };
    const failed = { operations: projectionWith({ phase: "terminal", errorClass: "runtime" }) };
    expect(
      countWatchdogRestarts([
        { id: "a", protocol: busy },
        { id: "b", protocol: failed },
        { id: "c", protocol: {} },
      ]),
    ).toEqual({ counted: 2, busyJobIds: ["a"] });
  });
});

describe("defaultHostBusy", () => {
  const quiet = async () => false;

  it("waits while an update prepares or has closed but still holds its lease", async () => {
    expect(
      await defaultHostBusy({
        maintenance: quiet,
        releaseStatus: async () => ({ open: false, releaseLeaseHeld: true }),
      }),
    ).toBe(true);
  });

  it("is busy while an update is open, the agent cannot tell, or a maintenance job is active", async () => {
    expect(
      await defaultHostBusy({ maintenance: quiet, releaseStatus: async () => ({ open: true }) }),
    ).toBe(true);
    expect(
      await defaultHostBusy({
        maintenance: quiet,
        releaseStatus: async () => ({ unavailable: true }),
      }),
    ).toBe(true);
    expect(
      await defaultHostBusy({
        maintenance: quiet,
        releaseStatus: async () => {
          throw new Error("agent unreachable");
        },
      }),
    ).toBe(true);
    const releaseStatus = vi.fn(async () => ({ open: false }));
    expect(await defaultHostBusy({ maintenance: async () => true, releaseStatus })).toBe(true);
    expect(releaseStatus).not.toHaveBeenCalled();
    expect(await defaultHostBusy({ maintenance: quiet, releaseStatus })).toBe(false);
  });

  it("asks the release status afresh on every check", async () => {
    let open = false;
    const releaseStatus = vi.fn(async () => ({ open }));
    expect(await defaultHostBusy({ maintenance: quiet, releaseStatus })).toBe(false);
    open = true;
    expect(await defaultHostBusy({ maintenance: quiet, releaseStatus })).toBe(true);
    expect(releaseStatus).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["an open update", async () => ({ open: true })],
    ["an unavailable status", async () => ({ unavailable: true as const })],
    [
      "a failing status read",
      async (): Promise<{ open: boolean }> => {
        throw new Error("agent unreachable");
      },
    ],
  ])("stops the restart for %s", async (_label, releaseStatus) => {
    const s = scenario({
      hostBusy: () => defaultHostBusy({ maintenance: quiet, releaseStatus }),
    });
    await s.sweep(1, healthy("photon", "c1"));
    await s.sweep(5, unhealthy("photon", "c1"));
    expect(s.enqueue).not.toHaveBeenCalled();
  });
});

describe("watchdogRestartStillWanted", () => {
  const job = { payload: { containerId: "c1" } };
  const deps = {
    settingOn: async () => true,
    hostBusy: async () => false,
    services: async () => [{ id: "photon", enabled: true, dependsOn: ["db"] }],
  };
  it("requires the same unhealthy container and current permission", async () => {
    const inspect = (services: InspectEntry[]) => async () =>
      ({ ok: true, result: { services }, at: 1 }) as InspectRead;
    const fresh = inspect(entries("photon", "c1", "unhealthy"));
    for (const read of [
      async (): Promise<InspectRead> => ({
        ok: true,
        at: Date.now(),
        result: {
          services: entries("photon", "c1", "unhealthy"),
          monitoringPausedSince: "2026-12-01T10:00:00.000Z",
        },
      }),
      inspect(entries("photon", "c2", "unhealthy")),
      inspect(entries("photon", "c1", "healthy")),
      inspect(entries("photon", "c1", "unhealthy", { leasedUntil: "2038-01-01" })),
      inspect(
        entries("photon", "c1", "unhealthy", { dependencyLeasedUntil: { db: "2038-01-01" } }),
      ),
    ]) {
      expect(await watchdogRestartStillWanted("photon", job, read, deps)).toBe(false);
    }
    expect(await watchdogRestartStillWanted("photon", job, fresh, deps)).toBe(true);
    expect(await watchdogRestartStillWanted("photon", {}, fresh, deps)).toBe(false);
    for (const override of [{ settingOn: async () => false }, { hostBusy: async () => true }])
      expect(await watchdogRestartStillWanted("photon", job, fresh, { ...deps, ...override })).toBe(
        false,
      );
  });

  it("skips unanswered inspections but continues observation", async () => {
    const failed = async () =>
      ({ ok: false, failure: "unreachable", errorClass: "network", at: 1 }) as InspectRead;
    expect(await watchdogRestartStillWanted("photon", job, failed, deps)).toBe(false);
    expect(await watchdogRestartStillWanted("photon", { observationOnly: true }, failed)).toBe(
      true,
    );
    const protocol = { operations: projectionWith({ phase: "terminal", errorClass: "runtime" }) };
    expect(await watchdogRestartStillWanted("photon", { protocol }, failed)).toBe(true);
  });
});

type InspectEntry = Extract<InspectRead, { ok: true }>["result"]["services"][number];
const decision = (available: boolean, execution: "direct" | "workflow" | "host") => ({
  available,
  execution,
  reason: available ? null : ("unavailable" as const),
  workflow: available && execution === "workflow" ? ("core-restart" as const) : null,
});
const ACTIONS: InspectEntry["actions"] = {
  start: decision(true, "direct"),
  stop: decision(true, "direct"),
  restart: decision(true, "direct"),
  update: decision(true, "direct"),
  build: decision(false, "direct"),
  logs: decision(true, "direct"),
  pull: decision(true, "direct"),
  apply: decision(true, "direct"),
};

interface EntryOptions {
  leasedUntil?: string;
  /** Lease deadlines of other services, reported beside this one. */
  dependencyLeasedUntil?: Record<string, string>;
}

function entries(
  serviceId: string,
  containerId: string,
  health: InspectEntry["health"],
  options: EntryOptions = {},
): InspectEntry[] {
  return [
    {
      serviceId,
      state: "running",
      actions: ACTIONS,
      health,
      containerId,
      ...(options.leasedUntil ? { leasedUntil: options.leasedUntil } : {}),
    },
    ...Object.entries(options.dependencyLeasedUntil ?? {}).map(
      ([id, leasedUntil]): InspectEntry => ({
        serviceId: id,
        state: "running",
        actions: ACTIONS,
        health: "healthy",
        containerId: `${id}-container`,
        leasedUntil,
      }),
    ),
  ];
}
const healthy = (id: string, container: string, options?: EntryOptions) =>
  entries(id, container, "healthy", options);
const unhealthy = (id: string, container: string, options?: EntryOptions) =>
  entries(id, container, "unhealthy", options);

interface MemoryJob {
  id: string;
  service: string;
  status: string;
  createdAt: number;
  startedAt: number | null;
  protocol: unknown;
}

/**
 * The service probe and the watchdog through the sweep engine in memory, with
 * jobs kept in a list; one sweep per minute from NOW.
 */
function scenario(
  options: {
    services?: Array<{ id: string; enabled: boolean; dependsOn: string[] }>;
    settingOn?: boolean;
    hostBusy?: () => Promise<boolean>;
  } = {},
) {
  const store = memoryStore();
  const items = new Map<string, AttentionInput>();
  const jobs: MemoryJob[] = [];
  const services = options.services ?? [
    { id: "photon", enabled: true, dependsOn: [] },
    { id: "otp", enabled: true, dependsOn: [] },
    { id: "dawarich-app", enabled: true, dependsOn: [] },
    { id: "dawarich-sidekiq", enabled: true, dependsOn: ["dawarich-app"] },
    { id: "api", enabled: true, dependsOn: [] },
  ];
  const state = {
    settingOn: options.settingOn ?? true,
    hostBusy: false,
    minute: 0,
    failEnqueue: false,
  };
  const enqueue = vi.fn(async (_type: string, payload: { service: string }) => {
    if (state.failEnqueue) throw new Error("job store unavailable");
    const id = `job-${jobs.length}`;
    jobs.push({
      id,
      service: payload.service,
      status: "queued",
      createdAt: NOW.getTime() + state.minute * 60_000,
      startedAt: null,
      protocol: {},
    });
    return id;
  });
  const raise = async (input: AttentionInput) => {
    items.set(input.key, input);
    store.items.add(input.key);
  };
  const resolve = async (key: string) => {
    items.delete(key);
    store.items.delete(key);
  };
  let inspect: InspectRead = { ok: true, result: { services: [] }, at: 0 };
  let freshHooks = createHooks();

  function createHooks() {
    const deps: Partial<WatchdogDeps> = {
      store,
      raise,
      resolve,
      enqueue,
      settingOn: async () => state.settingOn,
      inspect: async () => inspect,
      services: async () => services,
      hostBusy: options.hostBusy ?? (async () => state.hostBusy),
      activeRestart: async (serviceId) =>
        jobs.some(
          (job) =>
            job.service === serviceId &&
            ["queued", "running", "cancel_pending"].includes(job.status),
        ),
      restarts: async (serviceId, now) =>
        countWatchdogRestarts(
          jobs.filter(
            (job) =>
              job.service === serviceId &&
              job.startedAt !== null &&
              job.createdAt >= now.getTime() - WATCHDOG_WINDOW_MS,
          ),
        ),
      resolveBusyRestarted: async (serviceId, busyJobIds) => {
        const key = `service-watchdog-restarted:${serviceId}`;
        const ref = items.get(key)?.occurrenceRef;
        if (ref && busyJobIds.includes(ref)) await resolve(key);
      },
    };
    return createWatchdogHooks(deps);
  }

  async function sweep(times: number, read: InspectEntry[]): Promise<void> {
    for (let i = 0; i < times; i++) {
      const now = new Date(NOW.getTime() + state.minute * 60_000);
      state.minute += 1;
      inspect = { ok: true, result: { services: read }, at: 0 };
      const gather = async (): Promise<ServiceProbeInput> => ({
        now,
        selfHosted: true,
        pause: { paused: false, since: null },
        inspect,
        services,
        lastLifecycleJob: new Map(),
        observations: new Map(await store.read(["service-"])),
        storedKeys: await store.itemKeys(["service-"]),
      });
      await runOperationsSweep({
        probes: [createServiceProbe(gather)],
        store,
        attention: { raise, resolve },
        pause: { paused: false, since: null },
        selfHosted: true,
        now,
        signal: new AbortController().signal,
        hooks: freshHooks,
      });
    }
  }

  return {
    store,
    items,
    jobs,
    state,
    enqueue,
    sweep,
    settle(index: number, status: string, protocol: unknown = {}) {
      const job = jobs[index];
      if (!job) throw new Error(`no job ${index}`);
      job.status = status;
      job.startedAt = job.createdAt;
      job.protocol = protocol;
    },
    /** A new API process: the watchdog keeps nothing between runs but the stored state. */
    restartApi() {
      freshHooks = createHooks();
    },
  };
}

describe("the watchdog in the sweep", () => {
  it("prefixes its own keys only", () => {
    expect(createWatchdogHooks().prefixes).toEqual([...WATCHDOG_HOOK_PREFIXES]);
  });

  it("restarts after three unhealthy readings, records the job and needs three new readings for the next attempt", async () => {
    const s = scenario();
    await s.sweep(1, healthy("photon", "c1"));
    await s.sweep(2, unhealthy("photon", "c1"));
    expect(s.enqueue).not.toHaveBeenCalled();
    await s.sweep(1, unhealthy("photon", "c1"));
    expect(s.enqueue).toHaveBeenCalledWith(
      "service.restart",
      { service: "photon", initiator: "watchdog", containerId: "c1" },
      null,
    );
    expect(s.items.get("service-watchdog-restarted:photon")).toMatchObject({
      severity: "info",
      source: "operations",
      clearance: "acknowledge",
      occurrenceRef: "job-0",
      title: "The watchdog queued a restart for photon",
    });
    expect(s.store.observations.get("service-unhealthy:photon")).toMatchObject({
      badCount: 0,
      goodCount: 0,
      data: { containerId: "c1", everHealthy: true },
    });
    expect(s.items.has("service-unhealthy:photon")).toBe(true);
    s.settle(0, "succeeded");
    await s.sweep(2, unhealthy("photon", "c1"));
    expect(s.enqueue).toHaveBeenCalledTimes(1);
    await s.sweep(1, unhealthy("photon", "c1"));
    expect(s.enqueue).toHaveBeenCalledTimes(2);
    expect(s.items.get("service-watchdog-restarted:photon")?.occurrenceRef).toBe("job-1");
  });

  it("uses no budget and raises nothing when the agent refuses as busy", async () => {
    const s = scenario();
    await s.sweep(1, healthy("photon", "c1"));
    await s.sweep(3, unhealthy("photon", "c1"));
    s.settle(0, "failed", { operations: projectionWith({ phase: "refused", errorClass: "busy" }) });
    await s.sweep(1, unhealthy("photon", "c1"));
    expect(s.items.has("service-watchdog-restarted:photon")).toBe(false);
    await s.sweep(2, unhealthy("photon", "c1"));
    expect(s.enqueue).toHaveBeenCalledTimes(2);
  });

  it("counts other failures, survives an API restart, and gives up three readings after the last attempt", async () => {
    const s = scenario();
    await s.sweep(1, healthy("photon", "c1"));
    for (let attempt = 0; attempt < WATCHDOG_BUDGET; attempt++) {
      await s.sweep(3, unhealthy("photon", "c1"));
      s.settle(attempt, "failed");
      s.restartApi();
    }
    await s.sweep(2, unhealthy("photon", "c1"));
    expect(s.items.has("service-watchdog-exhausted:photon")).toBe(false);
    await s.sweep(1, unhealthy("photon", "c1"));
    expect(s.enqueue).toHaveBeenCalledTimes(3);
    expect(s.items.get("service-watchdog-exhausted:photon")).toMatchObject({
      severity: "critical",
      clearance: "condition",
      title: "The watchdog gave up restarting photon",
    });
    await s.sweep(5, unhealthy("photon", "c1"));
    expect(s.items.has("service-watchdog-exhausted:photon")).toBe(true);
    expect(s.enqueue).toHaveBeenCalledTimes(3);
    await s.sweep(9, healthy("photon", "c1"));
    expect(s.items.has("service-unhealthy:photon")).toBe(false);
    expect(s.items.has("service-watchdog-exhausted:photon")).toBe(true);
    await s.sweep(1, healthy("photon", "c1"));
    expect(s.items.has("service-watchdog-exhausted:photon")).toBe(false);
  });

  it("stays exhausted after its restarts have left the window", async () => {
    const s = scenario();
    await s.sweep(1, healthy("photon", "c1"));
    for (let attempt = 0; attempt < WATCHDOG_BUDGET; attempt++) {
      await s.sweep(3, unhealthy("photon", "c1"));
      s.settle(attempt, "failed");
    }
    await s.sweep(3, unhealthy("photon", "c1"));
    expect(s.items.has("service-watchdog-exhausted:photon")).toBe(true);
    await s.sweep(61, unhealthy("photon", "c1"));
    // Exhaustion stops it until the item clears, whatever the window says.
    expect(s.enqueue).toHaveBeenCalledTimes(3);
    expect(s.items.has("service-watchdog-exhausted:photon")).toBe(true);
  });

  it("resets the readings before it queues, so a failed enqueue never brings the next attempt early", async () => {
    const s = scenario();
    await s.sweep(1, healthy("photon", "c1"));
    s.state.failEnqueue = true;
    await s.sweep(3, unhealthy("photon", "c1"));
    expect(s.jobs).toEqual([]);
    expect(s.store.observations.get("service-unhealthy:photon")).toMatchObject({ badCount: 0 });
    expect(s.items.has("service-watchdog-restarted:photon")).toBe(false);
    s.state.failEnqueue = false;
    await s.sweep(2, unhealthy("photon", "c1"));
    expect(s.jobs).toEqual([]);
    await s.sweep(1, unhealthy("photon", "c1"));
    expect(s.jobs).toHaveLength(1);
  });

  it("does not count a restart still queued behind long jobs, and queues no second one", async () => {
    const s = scenario();
    await s.sweep(1, healthy("photon", "c1"));
    await s.sweep(3, unhealthy("photon", "c1"));
    await s.sweep(6, unhealthy("photon", "c1"));
    expect(s.enqueue).toHaveBeenCalledTimes(1);
    expect(s.items.has("service-watchdog-exhausted:photon")).toBe(false);
  });

  it("never restarts a service whose current container was never healthy, one under any lease, or one whose dependency is leased", async () => {
    const s = scenario();
    await s.sweep(10, unhealthy("otp", "c9"));
    await s.sweep(1, healthy("photon", "c1"));
    await s.sweep(5, unhealthy("photon", "c1", { leasedUntil: "2000-01-01T00:00:00Z" }));
    await s.sweep(1, healthy("dawarich-sidekiq", "c3"));
    await s.sweep(
      5,
      unhealthy("dawarich-sidekiq", "c3", {
        dependencyLeasedUntil: { "dawarich-app": "2999-01-01T00:00:00Z" },
      }),
    );
    expect(s.enqueue).not.toHaveBeenCalled();
  });

  it("never restarts a replaced container that has not been healthy yet", async () => {
    const s = scenario();
    await s.sweep(1, healthy("photon", "c1"));
    await s.sweep(5, unhealthy("photon", "c2"));
    expect(s.enqueue).not.toHaveBeenCalled();
  });

  it("never restarts an excluded service, while the host is busy, or with the setting off", async () => {
    const s = scenario();
    await s.sweep(1, healthy("api", "a1"));
    await s.sweep(5, unhealthy("api", "a1"));
    s.state.hostBusy = true;
    await s.sweep(1, healthy("photon", "c1"));
    await s.sweep(5, unhealthy("photon", "c1"));
    expect(s.enqueue).not.toHaveBeenCalled();
    s.state.hostBusy = false;
    s.state.settingOn = false;
    await s.sweep(2, unhealthy("photon", "c1"));
    expect(s.enqueue).not.toHaveBeenCalled();
    s.state.settingOn = true;
    await s.sweep(1, unhealthy("photon", "c1"));
    expect(s.enqueue).toHaveBeenCalledTimes(1);
  });

  it("resolves its items when the service is disabled and the exhaustion when the setting is off", async () => {
    const services = [{ id: "photon", enabled: true, dependsOn: [] as string[] }];
    const s = scenario({ services });
    await s.sweep(1, healthy("photon", "c1"));
    for (let attempt = 0; attempt < WATCHDOG_BUDGET; attempt++) {
      await s.sweep(3, unhealthy("photon", "c1"));
      s.settle(attempt, "failed");
    }
    await s.sweep(3, unhealthy("photon", "c1"));
    expect(s.items.has("service-watchdog-exhausted:photon")).toBe(true);
    s.state.settingOn = false;
    await s.sweep(1, unhealthy("photon", "c1"));
    expect(s.items.has("service-watchdog-exhausted:photon")).toBe(false);
    expect(s.items.has("service-watchdog-restarted:photon")).toBe(true);
    services[0] = { id: "photon", enabled: false, dependsOn: [] };
    await s.sweep(1, unhealthy("photon", "c1"));
    expect(s.items.has("service-watchdog-restarted:photon")).toBe(false);
  });

  it("raises nothing for an instance that is not self-hosted", async () => {
    const enqueue = vi.fn();
    const hooks = createWatchdogHooks({
      enqueue,
      settingOn: async () => true,
      inspect: async () => {
        throw new Error("must not read");
      },
    });
    await hooks.afterProbes(
      {
        now: NOW,
        signal: new AbortController().signal,
        selfHosted: false,
        pause: { paused: false, since: null },
        observations: new Map(),
        itemKeys: new Set(),
      },
      new Map(),
      { observations: new Map(), itemKeys: new Set(["service-unhealthy:photon"]) },
    );
    expect(enqueue).not.toHaveBeenCalled();
  });
});
