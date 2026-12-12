import { type AttentionInput, attentionActionSchema } from "@openmapx/core/api-contracts";
import { describe, expect, it } from "vitest";
import { memoryStore, type SeedObservation } from "../../__tests__/sweep-harness";
import type { InspectRead } from "../../agent-read-cache";
import {
  type MonitoringPause,
  OPERATIONS_PROBES,
  runOperationsSweep,
  type SweepContext,
} from "../../operations-sweep";
import { OPERATIONS_ITEM_TEXT } from "../item-text";
import {
  agentProbeReadings,
  createAgentProbe,
  createServiceProbe,
  type LifecycleJob,
  newestLifecycleJobs,
  type ServiceProbeInput,
  serviceProbeReadings,
  suppressedServiceIds,
} from "../service-probes";

type InspectEntry = Extract<InspectRead, { ok: true }>["result"]["services"][number];
type Service = ServiceProbeInput["services"][number];

const START = new Date("2026-12-01T00:00:00.000Z");
const START_ISO = START.toISOString();
const minutesFromStart = (minutes: number) => new Date(START.getTime() + minutes * 60_000);
const PAUSED: MonitoringPause = { paused: true, since: START };
const NOT_PAUSED: MonitoringPause = { paused: false, since: null };
const INSPECT_OK: InspectRead = { ok: true, result: { services: [] }, at: 0 };
const unreachable = (errorClass: string): InspectRead =>
  ({ ok: false, failure: "unreachable", errorClass, at: 0 }) as InspectRead;
const refused = (errorClass: string): InspectRead =>
  ({ ok: false, failure: "refused", errorClass, at: 0 }) as InspectRead;
const ACTIONS = {} as InspectEntry["actions"];
type EntryInput = Partial<Omit<InspectEntry, "serviceId" | "state">> & {
  serviceId: string;
  state: InspectEntry["state"];
};
const inspectWithAll = (entries: EntryInput[]): InspectRead => ({
  ok: true,
  result: { services: entries.map((entry) => ({ actions: ACTIONS, ...entry })) },
  at: 0,
});
const inspectWith = (entry: EntryInput) => inspectWithAll([entry]);

const DEFAULT_SERVICES: Service[] = [
  "api",
  "web",
  "postgis",
  "redis",
  "traefik",
  "data-manager",
  "valhalla",
  "photon",
  "otp",
  "motis-staging",
].map((id) => ({ id, enabled: true, dependsOn: [] }));

interface Step {
  inspect?: InspectRead;
  pause?: MonitoringPause;
  selfHosted?: boolean;
  services?: Service[];
  lastLifecycleJob?: ReadonlyMap<string, LifecycleJob>;
}

/** Both probes through the sweep engine in memory, one sweep per minute from START. */
function harness(
  options: { items?: string[]; observations?: SeedObservation[]; services?: Service[] } = {},
) {
  const store = memoryStore();
  for (const key of options.items ?? []) store.items.add(key);
  for (const seed of options.observations ?? [])
    store.observations.set(seed.key, {
      key: seed.key,
      badCount: seed.badCount,
      goodCount: seed.goodCount,
      since: seed.since ?? START,
      data: seed.data ?? null,
    });
  const raised: AttentionInput[] = [];
  const raisedAt: number[] = [];
  const resolved: string[] = [];
  let minute = 0;

  async function sweep(step: Step = {}): Promise<void> {
    const at = minute;
    const gather = async (context: SweepContext): Promise<ServiceProbeInput> => ({
      now: context.now,
      selfHosted: context.selfHosted,
      pause: context.pause,
      inspect: step.inspect ?? INSPECT_OK,
      services: step.services ?? options.services ?? DEFAULT_SERVICES,
      lastLifecycleJob: step.lastLifecycleJob ?? new Map(),
      observations: context.observations,
      storedKeys: context.itemKeys,
    });
    await runOperationsSweep({
      probes: [createAgentProbe(gather), createServiceProbe(gather)],
      store,
      attention: {
        async raise(input) {
          raised.push(input);
          raisedAt.push(at);
          store.items.add(input.key);
        },
        async resolve(key) {
          resolved.push(key);
          store.items.delete(key);
        },
      },
      pause: step.pause ?? NOT_PAUSED,
      selfHosted: step.selfHosted ?? true,
      now: minutesFromStart(at),
      signal: new AbortController().signal,
    });
    minute += 1;
  }

  const raisesOf = (key: string) => raised.filter((input) => input.key === key);
  return {
    raised,
    resolved,
    sweep,
    async sweeps(times: number, stepFor: (i: number) => Step): Promise<void> {
      for (let i = 0; i < times; i++) await sweep(stepFor(i));
    },
    raisedKeys: () => [...new Set(raised.map((input) => input.key))],
    raisedSeverities: (key: string) => raisesOf(key).map((input) => input.severity),
    raisedSeverity: (key: string) => raisesOf(key).at(-1)?.severity,
    raisedItem: (key: string) => raisesOf(key).at(-1),
    firstRaisedAtMinute: (key: string) => raisedAt[raised.findIndex((input) => input.key === key)],
    observation: (key: string) => store.observations.get(key),
  };
}

describe("agent and service probes", () => {
  it("gives no agent reading for busy, a pending handoff or a pause, and leaves open items alone", async () => {
    const h = harness({ items: ["ops-agent-unreachable", "service-unhealthy:valhalla"] });
    await h.sweep({ inspect: refused("busy") });
    await h.sweep({ inspect: refused("busy") });
    await h.sweep({ inspect: refused("recovery_required") });
    await h.sweep({ pause: PAUSED, inspect: INSPECT_OK });
    expect(h.raised).toEqual([]);
    expect(h.resolved).toEqual([]);
  });

  it("raises ops-agent-unreachable after two unreachable readings and makes it critical from the fifth", async () => {
    const h = harness();
    await h.sweeps(5, () => ({ inspect: unreachable("network") }));
    expect(h.raisedSeverities("ops-agent-unreachable")).toEqual([
      "warning",
      "warning",
      "warning",
      "critical",
    ]);
    await h.sweeps(2, () => ({ inspect: INSPECT_OK }));
    expect(h.resolved).toEqual(["ops-agent-unreachable"]);
  });

  it("treats a refused token or another release as a bad reading and names the class", async () => {
    const h = harness();
    await h.sweeps(2, () => ({ inspect: unreachable("authentication") }));
    expect(h.raisedItem("ops-agent-unreachable")).toMatchObject({
      detail: "Last error: authentication",
      action: { label: "Open Services", href: "/admin/system/services" },
    });
    const other = harness();
    await other.sweeps(2, () => ({ inspect: unreachable("other_release") }));
    expect(other.raisedItem("ops-agent-unreachable")).toMatchObject({
      detail: "Last error: other_release",
    });
  });

  it("reads the agent again once an update has paused monitoring for an hour and the agent has not answered for thirty minutes", async () => {
    const h = harness();
    await h.sweeps(150, () => ({ pause: PAUSED, inspect: unreachable("network") }));
    expect(h.raisedKeys()).toEqual(["ops-agent-unreachable"]);
    // The bounds hold from minute 60; the item is raised after two readings.
    expect(h.firstRaisedAtMinute("ops-agent-unreachable")).toBe(61);
    const answering = harness();
    await answering.sweeps(120, (i) => ({
      pause: PAUSED,
      inspect: i % 20 === 0 ? INSPECT_OK : unreachable("network"),
    }));
    // Never thirty minutes without an answer.
    expect(answering.raised).toEqual([]);
  });

  it("suppresses a service whose dependency is leased", async () => {
    const h = harness({
      services: [
        { id: "dawarich-app", enabled: true, dependsOn: [] },
        { id: "dawarich-sidekiq", enabled: true, dependsOn: ["dawarich-app"] },
      ],
    });
    await h.sweeps(5, () => ({
      inspect: inspectWithAll([
        {
          serviceId: "dawarich-app",
          state: "stopped",
          leasedUntil: minutesFromStart(60).toISOString(),
        },
        { serviceId: "dawarich-sidekiq", state: "running", health: "unhealthy" },
      ]),
    }));
    expect(h.raised).toEqual([]);
  });

  it("raises nothing for motis-staging stopped between builds, a batch stop, or an admin stop whose job was pruned", async () => {
    const h = harness();
    await h.sweeps(40, () => ({
      inspect: inspectWith({ serviceId: "motis-staging", state: "stopped" }),
    }));
    const batch = harness();
    // As reported for a service.batch.run row that stopped photon.
    await batch.sweeps(40, () => ({
      inspect: inspectWith({ serviceId: "photon", state: "stopped" }),
      lastLifecycleJob: new Map([
        ["photon", { type: "service.stop", status: "succeeded", finishedAt: START_ISO }],
      ]),
    }));
    await batch.sweeps(40, () => ({
      inspect: inspectWith({ serviceId: "photon", state: "stopped" }),
      lastLifecycleJob: new Map(),
    }));
    expect([...h.raised, ...batch.raised]).toEqual([]);
    expect(batch.observation("service-stopped:photon")?.data).toMatchObject({
      stoppedByAdminAt: expect.any(String),
    });
  });

  it("forgets an admin stop once the service is started again", async () => {
    const h = harness({
      observations: [
        {
          key: "service-stopped:photon",
          badCount: 0,
          goodCount: 3,
          data: { stoppedByAdminAt: START_ISO },
        },
      ],
    });
    const startedAfter = new Map([
      [
        "photon",
        {
          type: "service.start",
          status: "succeeded",
          finishedAt: minutesFromStart(1).toISOString(),
        },
      ],
    ]);
    await h.sweeps(31, () => ({
      inspect: inspectWith({ serviceId: "photon", state: "stopped" }),
      lastLifecycleJob: startedAfter,
    }));
    expect(h.raisedKeys()).toEqual(["service-stopped:photon"]);
    expect(h.observation("service-stopped:photon")?.data).toEqual({
      stoppedByAdminAt: null,
      runningAt: null,
    });
  });

  it("reports a crash after a stop that a batch restart ended, with or without the stop's job row", async () => {
    const stop = new Map([
      ["photon", { type: "service.stop", status: "succeeded", finishedAt: START_ISO }],
    ]);
    for (const afterRestart of [stop, new Map<string, LifecycleJob>()]) {
      const h = harness();
      await h.sweep({
        inspect: inspectWith({ serviceId: "photon", state: "stopped" }),
        lastLifecycleJob: stop,
      });
      // A batch restart brings photon back; its row is not the newest one read here.
      await h.sweeps(3, () => ({
        inspect: inspectWith({ serviceId: "photon", state: "running" }),
        lastLifecycleJob: stop,
      }));
      await h.sweeps(31, () => ({
        inspect: inspectWith({ serviceId: "photon", state: "stopped" }),
        lastLifecycleJob: afterRestart,
      }));
      expect(h.raisedKeys()).toEqual(["service-stopped:photon"]);
    }
  });

  it("keeps a stop that finished after the service was last seen running", async () => {
    const h = harness();
    await h.sweep({ inspect: inspectWith({ serviceId: "photon", state: "running" }) });
    const stop = new Map([
      [
        "photon",
        {
          type: "service.stop",
          status: "succeeded",
          finishedAt: minutesFromStart(0.5).toISOString(),
        },
      ],
    ]);
    await h.sweeps(40, () => ({
      inspect: inspectWith({ serviceId: "photon", state: "stopped" }),
      lastLifecycleJob: stop,
    }));
    await h.sweeps(5, () => ({
      inspect: inspectWith({ serviceId: "photon", state: "stopped" }),
      lastLifecycleJob: new Map(),
    }));
    expect(h.raised).toEqual([]);
  });

  it("resolves an unhealthy item once an administrator stops the service", async () => {
    const h = harness();
    await h.sweeps(3, () => ({
      inspect: inspectWith({ serviceId: "valhalla", state: "running", health: "unhealthy" }),
    }));
    expect(h.raisedKeys()).toEqual(["service-unhealthy:valhalla"]);
    const stop = new Map([
      [
        "valhalla",
        {
          type: "service.stop",
          status: "succeeded",
          finishedAt: minutesFromStart(3.5).toISOString(),
        },
      ],
    ]);
    await h.sweeps(3, () => ({
      inspect: inspectWith({ serviceId: "valhalla", state: "stopped" }),
      lastLifecycleJob: stop,
    }));
    expect(h.resolved).toEqual(["service-unhealthy:valhalla"]);
    const crashed = harness({ items: ["service-unhealthy:valhalla"] });
    await crashed.sweeps(5, () => ({
      inspect: inspectWith({ serviceId: "valhalla", state: "stopped" }),
    }));
    expect(crashed.resolved).toEqual([]);
  });

  it("clears ops-agent-unreachable when the agent answers again during the pause that raised it", async () => {
    const h = harness();
    await h.sweeps(62, () => ({ pause: PAUSED, inspect: unreachable("network") }));
    expect(h.raisedKeys()).toEqual(["ops-agent-unreachable"]);
    await h.sweeps(2, () => ({ pause: PAUSED, inspect: INSPECT_OK }));
    expect(h.resolved).toEqual(["ops-agent-unreachable"]);
    expect(h.observation("ops-agent-unreachable")).toBeUndefined();
  });

  it("keeps no agent row once an answering agent's item is cleared", async () => {
    const h = harness();
    await h.sweeps(2, () => ({ inspect: unreachable("network") }));
    await h.sweeps(2, () => ({ inspect: INSPECT_OK }));
    expect(h.resolved).toEqual(["ops-agent-unreachable"]);
    expect(h.observation("ops-agent-unreachable")).toBeUndefined();
    await h.sweeps(3, () => ({ inspect: INSPECT_OK }));
    expect(h.observation("ops-agent-unreachable")).toBeUndefined();
  });

  it("never judges a leased service, and judges it again once the lease is past its deadline", async () => {
    const h = harness();
    await h.sweeps(4, (i) => ({
      inspect: inspectWith({
        serviceId: "valhalla",
        state: "running",
        health: "unhealthy",
        leasedUntil: minutesFromStart(i < 3 ? 60 : 1).toISOString(),
      }),
    }));
    expect(h.raisedKeys()).toEqual([]);
    await h.sweeps(3, () => ({
      inspect: inspectWith({
        serviceId: "valhalla",
        state: "running",
        health: "unhealthy",
        leasedUntil: "2000-01-01T00:00:00Z",
      }),
    }));
    expect(h.raisedKeys()).toEqual(["service-unhealthy:valhalla"]);
  });

  it("raises nothing for a service that is starting for minutes or flaps between starting and healthy", async () => {
    const h = harness();
    await h.sweeps(20, (i) => ({
      inspect: inspectWith({
        serviceId: "valhalla",
        state: "running",
        health: i % 2 ? "starting" : "healthy",
      }),
    }));
    await h.sweeps(10, () => ({
      inspect: inspectWith({ serviceId: "otp", state: "running", health: "starting" }),
    }));
    expect(h.raised).toEqual([]);
  });

  it("raises unhealthy after three readings, restarting after two, and clears after three good ones", async () => {
    const h = harness();
    await h.sweeps(2, () => ({
      inspect: inspectWith({ serviceId: "valhalla", state: "running", health: "unhealthy" }),
    }));
    expect(h.raised).toEqual([]);
    await h.sweep({
      inspect: inspectWith({ serviceId: "valhalla", state: "running", health: "unhealthy" }),
    });
    await h.sweeps(2, () => ({ inspect: inspectWith({ serviceId: "api", state: "restarting" }) }));
    expect(h.raisedKeys()).toEqual(["service-unhealthy:valhalla", "service-unhealthy:api"]);
    expect(h.raisedSeverity("service-unhealthy:api")).toBe("critical");
    expect(h.raisedSeverity("service-unhealthy:valhalla")).toBe("warning");
    await h.sweeps(3, () => ({
      inspect: inspectWith({ serviceId: "valhalla", state: "running", health: "none" }),
    }));
    expect(h.resolved).toContain("service-unhealthy:valhalla");
  });

  it("raises a stopped core service after two readings, another service after thirty minutes, and nothing after an admin stop", async () => {
    const h = harness();
    await h.sweeps(2, () => ({ inspect: inspectWith({ serviceId: "postgis", state: "stopped" }) }));
    expect(h.raisedSeverity("service-stopped:postgis")).toBe("critical");
    await h.sweeps(30, () => ({ inspect: inspectWith({ serviceId: "photon", state: "stopped" }) }));
    expect(h.raisedKeys()).not.toContain("service-stopped:photon");
    await h.sweep({ inspect: inspectWith({ serviceId: "photon", state: "stopped" }) });
    expect(h.raisedSeverity("service-stopped:photon")).toBe("info");
    const stopped = harness();
    await stopped.sweeps(40, () => ({
      inspect: inspectWith({ serviceId: "photon", state: "stopped" }),
      lastLifecycleJob: new Map([
        ["photon", { type: "service.stop", status: "succeeded", finishedAt: START_ISO }],
      ]),
    }));
    expect(stopped.raised).toEqual([]);
  });

  it("raises unverified after two readings", async () => {
    const h = harness();
    await h.sweeps(2, () => ({
      inspect: inspectWith({ serviceId: "valhalla", state: "unverified" }),
    }));
    expect(h.raisedKeys()).toEqual(["service-unverified:valhalla"]);
    expect(h.raisedItem("service-unverified:valhalla")).toMatchObject({
      severity: "warning",
      title: "OpenMapX cannot verify the container of valhalla",
    });
  });

  it("detects a crash loop of one container and forgets the samples of an old one", async () => {
    const h = harness();
    for (const count of [0, 1, 2, 3])
      await h.sweep({
        inspect: inspectWith({
          serviceId: "photon",
          state: "running",
          containerId: "c1",
          restartCount: count,
        }),
      });
    expect(h.raisedKeys()).toEqual(["service-crash-loop:photon"]);
    expect(h.raisedSeverity("service-crash-loop:photon")).toBe("critical");
    const fresh = harness();
    await fresh.sweeps(2, (i) => ({
      inspect: inspectWith({
        serviceId: "photon",
        state: "running",
        containerId: "c1",
        restartCount: i * 2,
      }),
    }));
    await fresh.sweep({
      inspect: inspectWith({
        serviceId: "photon",
        state: "running",
        containerId: "c2",
        restartCount: 3,
      }),
    });
    expect(fresh.raised).toEqual([]);
    expect(fresh.observation("service-crash-loop:photon")?.data).toMatchObject({
      containerId: "c2",
      samples: [[expect.any(String), 3]],
      lastRiseAt: null,
    });
    await h.sweeps(31, () => ({
      inspect: inspectWith({
        serviceId: "photon",
        state: "running",
        containerId: "c1",
        restartCount: 3,
      }),
    }));
    expect(h.resolved).toContain("service-crash-loop:photon");
    expect(
      (h.observation("service-crash-loop:photon")?.data as { samples: unknown[] }).samples,
    ).toHaveLength(15);
  });

  it("resolves the items of a disabled or removed service at once", async () => {
    const h = harness({
      items: ["service-unhealthy:photon", "service-stopped:gone"],
      observations: [{ key: "service-unhealthy:photon", badCount: 4, goodCount: 0 }],
    });
    await h.sweep({
      inspect: INSPECT_OK,
      services: [{ id: "photon", enabled: false, dependsOn: [] }],
    });
    expect(h.resolved).toEqual(["service-unhealthy:photon", "service-stopped:gone"]);
    expect(h.observation("service-unhealthy:photon")).toBeUndefined();
  });

  it("keeps the items of a service the agent still inspects but the registry has not loaded", async () => {
    const h = harness({ items: ["service-unhealthy:community"] });
    await h.sweep({
      inspect: inspectWith({ serviceId: "community", state: "running", health: "unhealthy" }),
    });
    expect(h.resolved).toEqual([]);
  });

  it("reports nothing gone while the agent gives no inspection or monitoring is paused", async () => {
    const h = harness({ items: ["service-unhealthy:removed"] });
    await h.sweep({ inspect: unreachable("network") });
    await h.sweep({ inspect: refused("busy") });
    await h.sweep({ inspect: INSPECT_OK, pause: PAUSED });
    expect(h.resolved).toEqual([]);
  });

  it("remembers whether the current container was ever healthy", async () => {
    const h = harness();
    await h.sweep({
      inspect: inspectWith({
        serviceId: "otp",
        state: "running",
        containerId: "c1",
        health: "healthy",
      }),
    });
    await h.sweep({
      inspect: inspectWith({
        serviceId: "otp",
        state: "running",
        containerId: "c1",
        health: "unhealthy",
      }),
    });
    expect(h.observation("service-unhealthy:otp")?.data).toEqual({
      containerId: "c1",
      everHealthy: true,
    });
    await h.sweep({
      inspect: inspectWith({
        serviceId: "otp",
        state: "running",
        containerId: "c2",
        health: "unhealthy",
      }),
    });
    expect(h.observation("service-unhealthy:otp")?.data).toEqual({
      containerId: "c2",
      everHealthy: false,
    });
  });

  it("raises nothing outside a self-hosted deployment", async () => {
    const h = harness();
    await h.sweeps(5, () => ({ selfHosted: false, inspect: unreachable("network") }));
    await h.sweeps(5, () => ({
      selfHosted: false,
      inspect: inspectWith({ serviceId: "api", state: "stopped" }),
    }));
    expect(h.raised).toEqual([]);
  });

  it("are the sweep's registered probes", () => {
    expect(OPERATIONS_PROBES.map((probe) => probe.prefixes).slice(0, 2)).toEqual([
      ["ops-agent-unreachable"],
      ["service-unhealthy:", "service-stopped:", "service-unverified:", "service-crash-loop:"],
    ]);
  });
});

describe("agentProbeReadings", () => {
  const input = (overrides: Partial<ServiceProbeInput>): ServiceProbeInput => ({
    now: minutesFromStart(10),
    selfHosted: true,
    pause: NOT_PAUSED,
    inspect: INSPECT_OK,
    services: [],
    lastLifecycleJob: new Map(),
    observations: new Map(),
    storedKeys: new Set(),
    ...overrides,
  });
  const stored = (unreachableSince: string | null) =>
    new Map([
      [
        "ops-agent-unreachable",
        {
          key: "ops-agent-unreachable",
          badCount: 1,
          goodCount: 0,
          since: START,
          data: { unreachableSince },
        },
      ],
    ]);

  it("keeps when the agent stopped answering across busy answers and clears it on an answer", () => {
    expect(
      agentProbeReadings(input({ inspect: unreachable("timeout") })).readings[0],
    ).toMatchObject({
      kind: "bad",
      data: { unreachableSince: minutesFromStart(10).toISOString() },
    });
    expect(
      agentProbeReadings(
        input({ inspect: unreachable("timeout"), observations: stored(START_ISO) }),
      ).readings[0],
    ).toMatchObject({ data: { unreachableSince: START_ISO } });
    expect(
      agentProbeReadings(
        input({ inspect: refused("busy"), pause: PAUSED, observations: stored(START_ISO) }),
      ).readings,
    ).toEqual([
      { key: "ops-agent-unreachable", kind: "data", data: { unreachableSince: START_ISO } },
    ]);
    expect(
      agentProbeReadings(input({ inspect: INSPECT_OK, observations: stored(START_ISO) }))
        .readings[0],
    ).toMatchObject({ kind: "good", data: null });
  });

  it("writes nothing during a pause while the agent answers and nothing is stored", () => {
    expect(agentProbeReadings(input({ pause: PAUSED }))).toEqual({ readings: [], gone: [] });
  });
});

describe("serviceProbeReadings", () => {
  it("gives no stopped reading for an on-demand service and none for paused or unknown states", () => {
    const output = serviceProbeReadings({
      now: START,
      selfHosted: true,
      pause: NOT_PAUSED,
      inspect: inspectWithAll([
        { serviceId: "motis-staging", state: "stopped" },
        { serviceId: "photon", state: "paused" },
        { serviceId: "otp", state: "unknown" },
      ]),
      services: DEFAULT_SERVICES,
      lastLifecycleJob: new Map(),
      observations: new Map(),
      storedKeys: new Set(),
    });
    expect(output.readings.map((reading) => `${reading.key}=${reading.kind}`)).toEqual([
      "service-unverified:motis-staging=good",
      "service-unverified:photon=good",
      "service-unverified:otp=good",
    ]);
  });
});

describe("suppressedServiceIds", () => {
  const services: Service[] = [
    { id: "a", enabled: true, dependsOn: [] },
    { id: "c", enabled: true, dependsOn: ["b"] },
    { id: "b", enabled: true, dependsOn: ["a"] },
    { id: "d", enabled: true, dependsOn: [] },
  ];

  it("suppresses a leased service and everything that depends on it transitively", () => {
    expect(
      suppressedServiceIds(
        services,
        [{ serviceId: "a", leasedUntil: minutesFromStart(5).toISOString() }],
        START,
      ),
    ).toEqual(new Set(["a", "b", "c"]));
  });

  it("suppresses nothing for a lease past its deadline", () => {
    expect(
      suppressedServiceIds(
        services,
        [{ serviceId: "a", leasedUntil: minutesFromStart(-1).toISOString() }],
        START,
      ),
    ).toEqual(new Set());
  });
});

describe("newestLifecycleJobs", () => {
  it("takes the later of a service's own job and a batch over all services", () => {
    const at = (minutes: number) => minutesFromStart(minutes);
    const ms = (minutes: number) => at(minutes).getTime();
    const jobs = newestLifecycleJobs(
      [
        { service: "photon", type: "service.start", status: "succeeded", finished_ms: ms(1) },
        { service: "otp", type: "service.start", status: "succeeded", finished_ms: ms(9) },
      ],
      [{ type: "service.stop", status: "succeeded", finished_ms: ms(5) }],
      ["photon", "otp", "valhalla"],
    );
    expect(Object.fromEntries(jobs)).toEqual({
      photon: { type: "service.stop", status: "succeeded", finishedAt: at(5).toISOString() },
      otp: { type: "service.start", status: "succeeded", finishedAt: at(9).toISOString() },
      valhalla: { type: "service.stop", status: "succeeded", finishedAt: at(5).toISOString() },
    });
  });

  it("leaves out services nobody asked for, whether a batch or their own job names them", () => {
    const at = (minutes: number) => minutesFromStart(minutes);
    const ms = (minutes: number) => at(minutes).getTime();
    const jobs = newestLifecycleJobs(
      [
        { service: "photon", type: "service.restart", status: "succeeded", finished_ms: ms(2) },
        { service: "valhalla", type: "service.restart", status: "succeeded", finished_ms: ms(3) },
        { service: "otp", type: "service.stop", status: "failed", finished_ms: ms(4) },
      ],
      [],
      ["photon"],
    );
    expect(Object.fromEntries(jobs)).toEqual({
      photon: { type: "service.restart", status: "succeeded", finishedAt: at(2).toISOString() },
    });
  });
});

describe("OPERATIONS_ITEM_TEXT", () => {
  it("gives every item a title and an action the attention contract accepts", () => {
    const texts = [
      OPERATIONS_ITEM_TEXT["ops-agent-unreachable"]({ errorClass: "network" }),
      OPERATIONS_ITEM_TEXT["service-unhealthy"]({ serviceId: "valhalla" }),
      OPERATIONS_ITEM_TEXT["service-stopped"]({ serviceId: "valhalla" }),
      OPERATIONS_ITEM_TEXT["service-unverified"]({ serviceId: "valhalla" }),
      OPERATIONS_ITEM_TEXT["service-crash-loop"]({ serviceId: "valhalla" }),
      OPERATIONS_ITEM_TEXT["service-watchdog-restarted"]({
        serviceId: "valhalla",
        jobId: "0193b4a0-0000-7000-8000-000000000000",
      }),
      OPERATIONS_ITEM_TEXT["service-watchdog-exhausted"]({ serviceId: "valhalla" }),
      OPERATIONS_ITEM_TEXT["storage-low"]({ filesystem: "data", sharedWith: ["state", "backups"] }),
      OPERATIONS_ITEM_TEXT["job-failed"]({
        type: "data.build",
        jobId: "j1",
        source: "data-manager",
      }),
      OPERATIONS_ITEM_TEXT["job-recovery-required"]({
        type: "service.apply",
        jobId: "j2",
        source: "application",
      }),
      OPERATIONS_ITEM_TEXT["integration-unhealthy"]({ integrationId: "openconditions" }),
      OPERATIONS_ITEM_TEXT["integration-task-failing"]({ integrationId: "demo", task: "refresh" }),
      OPERATIONS_ITEM_TEXT["integration-task-failing"]({ integrationId: "demo", task: "a b/c" }),
      OPERATIONS_ITEM_TEXT["tls-certificate-expiring"]({ days: 5 }),
      OPERATIONS_ITEM_TEXT["tls-certificate-untrusted"](),
      OPERATIONS_ITEM_TEXT["notifications-unconfigured"](),
      OPERATIONS_ITEM_TEXT["notification-delivery-failing"]({ channel: "email" }),
      OPERATIONS_ITEM_TEXT["service-unhealthy"]({ serviceId: ".." }),
      OPERATIONS_ITEM_TEXT["job-failed"]({ type: "x", jobId: "a&b", source: "application" }),
    ];
    for (const text of texts) {
      expect(text.title.length).toBeGreaterThan(0);
      expect(attentionActionSchema.safeParse(text.action).success, text.action.href).toBe(true);
    }
    expect(texts.map((text) => text.action.href)).toEqual([
      "/admin/system/services",
      "/admin/system/services/valhalla",
      "/admin/system/services/valhalla",
      "/admin/system/services/valhalla",
      "/admin/system/services/valhalla",
      "/admin/activity?tab=jobs&job=0193b4a0-0000-7000-8000-000000000000&jobSource=application",
      "/admin/system/services/valhalla",
      "/admin/system/health",
      "/admin/activity?tab=jobs&job=j1&jobSource=data-manager",
      "/admin/activity?tab=jobs&job=j2&jobSource=application",
      "/admin/integrations/openconditions",
      "/admin/activity?tab=jobs&source=integration-task",
      "/admin/activity?tab=jobs&source=integration-task",
      "/admin/system/deployment",
      "/admin/system/deployment",
      "/admin/settings/notifications",
      "/admin/settings/notifications",
      "/admin/system/services",
      "/admin/activity?tab=jobs",
    ]);
  });

  it("writes the titles the notifications carry", () => {
    expect(
      OPERATIONS_ITEM_TEXT["storage-low"]({ filesystem: "data", sharedWith: ["state"] }).title,
    ).toBe("Disk space low (data, state)");
    expect(OPERATIONS_ITEM_TEXT["tls-certificate-expiring"]({ days: 1 }).title).toBe(
      "The TLS certificate expires in 1 day",
    );
    expect(OPERATIONS_ITEM_TEXT["tls-certificate-expiring"]({ days: -2 }).title).toBe(
      "The TLS certificate has expired",
    );
    expect(
      OPERATIONS_ITEM_TEXT["job-recovery-required"]({
        type: "service.apply",
        jobId: "j",
        source: "application",
      }).title,
    ).toBe("A job needs recovery: service.apply");
  });
});
