import type { AttentionInput } from "@openmapx/core/api-contracts";
import type { ObservationStore, Reading, StoredObservation } from "../attention-observations";
import {
  type MonitoringPause,
  type Probe,
  type ProbeOutput,
  runOperationsSweep,
  type SweepHooks,
} from "../operations-sweep";

/** Observations and item keys kept in memory, shared by harnesses to model an API restart. */
export interface MemoryStore extends ObservationStore {
  observations: Map<string, StoredObservation>;
  items: Set<string>;
}

const underAny = (key: string, prefixes: readonly string[]) =>
  prefixes.some((prefix) => key.startsWith(prefix));

export function memoryStore(): MemoryStore {
  const observations = new Map<string, StoredObservation>();
  const items = new Set<string>();
  return {
    observations,
    items,
    async read(prefixes) {
      return new Map([...observations].filter(([key]) => underAny(key, prefixes)));
    },
    async itemKeys(prefixes) {
      return new Set([...items].filter((key) => underAny(key, prefixes)));
    },
    async write(observation) {
      observations.set(observation.key, { ...observation });
    },
    async remove(key) {
      observations.delete(key);
    },
  };
}

export interface SeedObservation {
  key: string;
  badCount: number;
  goodCount: number;
  since?: Date;
  data?: unknown;
}

export interface SweepHarnessOptions {
  store?: MemoryStore;
  items?: readonly string[];
  observations?: readonly SeedObservation[];
  pause?: MonitoringPause;
  selfHosted?: boolean;
  now?: Date;
  signal?: AbortSignal;
  /** Keys whose raise or resolve throws, recorded neither as raised nor as resolved. */
  failingKeys?: readonly string[];
}

/** The prefix a fixed probe owns for a key: up to its first colon, or the whole key. */
function ownPrefix(key: string): string {
  const colon = key.indexOf(":");
  return colon === -1 ? key : key.slice(0, colon + 1);
}

let probeCount = 0;

/** A probe that returns the same output on every run and owns the prefixes of its keys. */
export function fixedProbe(readings: Reading[], gone: string[] = [], name?: string): Probe {
  probeCount += 1;
  const prefixes = [...new Set([...readings.map((r) => r.key), ...gone].map(ownPrefix))];
  return {
    name: name ?? `fixed-${probeCount}`,
    prefixes,
    async run(): Promise<ProbeOutput> {
      return { readings, gone };
    },
  };
}

/**
 * A job protocol's `operations` projection holding one finished
 * `service.restart` operation, refused at admission or ended with `errorClass`.
 */
export function projectionWith(operation: { phase: "refused" | "terminal"; errorClass: string }) {
  const operationKey = "opk1_watchdog-restart-0001";
  return {
    version: 1,
    steps: {},
    eventTotal: 0,
    byteTotal: 0,
    truncated: false,
    operations: {
      [operationKey]: {
        kind: "service.restart",
        operationKey,
        phase: operation.phase,
        errorClass: operation.errorClass,
        terminal: true,
        cursor: 0,
        events: 0,
        bytes: 0,
        truncated: false,
      },
    },
  };
}

/** A probe that owns `prefixes` and throws on every run. */
export function throwingProbe(prefixes: readonly string[], name?: string): Probe {
  probeCount += 1;
  return {
    name: name ?? `throwing-${probeCount}`,
    prefixes,
    async run(): Promise<ProbeOutput> {
      throw new Error("probe failed");
    },
  };
}

/** One sweep run against an in-memory store, recording raises and resolutions. */
export function createSweepHarness(options: SweepHarnessOptions = {}) {
  const store = options.store ?? memoryStore();
  for (const key of options.items ?? []) store.items.add(key);
  for (const seed of options.observations ?? [])
    store.observations.set(seed.key, {
      key: seed.key,
      badCount: seed.badCount,
      goodCount: seed.goodCount,
      since: seed.since ?? new Date(0),
      data: seed.data ?? null,
    });
  const raised: AttentionInput[] = [];
  const resolved: string[] = [];
  let tick = 0;
  const failing = new Set(options.failingKeys ?? []);
  const attention = {
    async raise(input: AttentionInput) {
      if (failing.has(input.key)) throw new Error(`raise of ${input.key} failed`);
      raised.push(input);
      store.items.add(input.key);
    },
    async resolve(key: string) {
      if (failing.has(key)) throw new Error(`resolve of ${key} failed`);
      resolved.push(key);
      store.items.delete(key);
    },
  };
  async function run(probes: readonly Probe[], hooks?: SweepHooks): Promise<void> {
    const base = options.now?.getTime() ?? Date.parse("2026-12-01T00:00:00.000Z");
    const now = new Date(base + tick * 60_000);
    tick += 1;
    await runOperationsSweep({
      probes,
      store,
      attention,
      pause: options.pause ?? { paused: false, since: null },
      selfHosted: options.selfHosted ?? true,
      now,
      signal: options.signal ?? new AbortController().signal,
      ...(hooks ? { hooks } : {}),
    });
  }
  return {
    store,
    raised,
    resolved,
    run,
    async runTimes(times: number, probes: readonly Probe[], hooks?: SweepHooks): Promise<void> {
      for (let i = 0; i < times; i++) await run(probes, hooks);
    },
    observation(key: string): StoredObservation | undefined {
      return store.observations.get(key);
    },
  };
}
