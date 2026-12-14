import type { AttentionInput } from "@openmapx/core/api-contracts";
import { describe, expect, it, vi } from "vitest";
import type { InspectRead } from "../agent-read-cache";
import { createServiceProbe, type ServiceProbeInput } from "../operations-probes/service-probes";
import { runOperationsSweep } from "../operations-sweep";
import {
  createWatchdogHooks,
  WATCHDOG_HOOK_PREFIXES,
  type WatchdogReceipt,
} from "../operations-watchdog";
import { memoryStore } from "./sweep-harness";

const enqueue = vi.hoisted(() => vi.fn());
vi.mock("../job-runner", () => ({ jobRunner: { enqueue } }));

const NOW = new Date("2026-12-01T00:00:00.000Z");

type InspectEntry = Extract<InspectRead, { ok: true }>["result"]["services"][number];
const decision = { available: true, execution: "direct" as const, reason: null, workflow: null };
const entry = (serviceId: string, health: InspectEntry["health"]): InspectEntry => ({
  serviceId,
  state: "running",
  health,
  containerId: "c1",
  actions: {
    start: decision,
    stop: decision,
    restart: decision,
    update: decision,
    build: decision,
    logs: decision,
    pull: decision,
    apply: decision,
  },
});

/** The service probe and the watchdog's items through the sweep engine, one sweep per minute. */
function scenario(services = [{ id: "photon", enabled: true }]) {
  const store = memoryStore();
  const items = new Map<string, AttentionInput>();
  const receipts: WatchdogReceipt[] = [];
  let minute = 0;
  let read: InspectEntry[] = [];
  const raise = async (input: AttentionInput) => {
    items.set(input.key, input);
    store.items.add(input.key);
  };
  const resolve = async (key: string) => {
    items.delete(key);
    store.items.delete(key);
  };
  const hooks = createWatchdogHooks({
    raise,
    resolve,
    receipts: async (since) => receipts.filter((receipt) => receipt.createdAt >= since),
    services: async () => services,
    inspect: async () => ({ ok: true, result: { services: read }, at: 0 }),
  });
  return {
    items,
    receipts,
    services,
    /** The host's receipt of an attempt `ago` minutes before the next sweep. */
    attempt(id: string, ago = 0) {
      const createdAt = new Date(NOW.getTime() + (minute - ago) * 60_000);
      receipts.push({ id, serviceId: "photon", createdAt });
    },
    async sweep(times: number, entries: InspectEntry[]) {
      for (let i = 0; i < times; i++) {
        const now = new Date(NOW.getTime() + minute * 60_000);
        minute += 1;
        read = entries;
        const inspect: InspectRead = { ok: true, result: { services: entries }, at: 0 };
        const gather = async (): Promise<ServiceProbeInput> => ({
          now,
          selfHosted: true,
          pause: { paused: false, since: null },
          inspect,
          services: services.map((service) => ({ ...service, dependsOn: [] })),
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
          hooks,
        });
      }
    },
  };
}

describe("the watchdog's items", () => {
  it("prefixes its own keys only", () => {
    expect(createWatchdogHooks().prefixes).toEqual([...WATCHDOG_HOOK_PREFIXES]);
  });

  it("never queues a restart, however long a service stays unhealthy", async () => {
    const s = scenario();
    await s.sweep(1, [entry("photon", "healthy")]);
    await s.sweep(30, [entry("photon", "unhealthy")]);
    expect(s.items.has("service-unhealthy:photon")).toBe(true);
    expect(enqueue).not.toHaveBeenCalled();
    expect([...s.items.keys()].filter((key) => key.startsWith("service-watchdog"))).toEqual([]);
  });

  it("shows each host attempt of the last hour once, with its receipt", async () => {
    const s = scenario();
    s.attempt("job-0", 61);
    await s.sweep(1, [entry("photon", "unhealthy")]);
    expect(s.items.has("service-watchdog-restarted:photon")).toBe(false);
    s.attempt("job-1");
    await s.sweep(1, [entry("photon", "starting")]);
    expect(s.items.get("service-watchdog-restarted:photon")).toMatchObject({
      severity: "info",
      source: "operations",
      clearance: "acknowledge",
      occurrenceRef: "job-1",
      title: "The watchdog tried to restart photon",
      action: expect.objectContaining({ href: expect.stringContaining("job-1") }),
    });
    // The item outlives the hour until it is acknowledged.
    await s.sweep(70, [entry("photon", "healthy")]);
    expect(s.items.get("service-watchdog-restarted:photon")?.occurrenceRef).toBe("job-1");
  });

  it("shows the hourly limit while three attempts are within the last hour", async () => {
    const s = scenario();
    s.attempt("job-2", 50);
    s.attempt("job-3", 30);
    await s.sweep(1, [entry("photon", "unhealthy")]);
    expect(s.items.has("service-watchdog-exhausted:photon")).toBe(false);
    s.attempt("job-4", 0);
    await s.sweep(1, [entry("photon", "unhealthy")]);
    expect(s.items.get("service-watchdog-exhausted:photon")).toMatchObject({
      severity: "critical",
      clearance: "condition",
      title: "The watchdog reached its hourly restart limit for photon",
    });
    expect(s.items.get("service-watchdog-restarted:photon")?.occurrenceRef).toBe("job-4");
    // The first attempt, from minute -50, leaves the window at minute 11.
    await s.sweep(9, [entry("photon", "unhealthy")]);
    expect(s.items.has("service-watchdog-exhausted:photon")).toBe(true);
    await s.sweep(1, [entry("photon", "unhealthy")]);
    expect(s.items.has("service-watchdog-exhausted:photon")).toBe(false);
  });

  it("resolves its items for a disabled service but keeps them for one not loaded yet", async () => {
    const s = scenario([]);
    for (const ago of [3, 2, 1]) s.attempt(`job-${ago}`, ago);
    await s.sweep(1, [entry("photon", "unhealthy")]);
    expect(s.items.size).toBe(0);
    s.services.push({ id: "photon", enabled: true });
    await s.sweep(1, [entry("photon", "unhealthy")]);
    expect(s.items.has("service-watchdog-exhausted:photon")).toBe(true);
    s.services.length = 0;
    await s.sweep(1, [entry("photon", "unhealthy")]);
    expect(s.items.has("service-watchdog-exhausted:photon")).toBe(true);
    s.services.push({ id: "photon", enabled: false });
    await s.sweep(1, [entry("photon", "unhealthy")]);
    expect(s.items.has("service-watchdog-exhausted:photon")).toBe(false);
    expect(s.items.has("service-watchdog-restarted:photon")).toBe(false);
  });

  it("raises nothing for an instance that is not self-hosted", async () => {
    const receipts = vi.fn();
    const hooks = createWatchdogHooks({ receipts });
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
      { observations: new Map(), itemKeys: new Set(["service-watchdog-exhausted:photon"]) },
    );
    expect(receipts).not.toHaveBeenCalled();
  });
});
