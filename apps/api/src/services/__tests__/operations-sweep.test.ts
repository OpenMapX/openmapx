import { describe, expect, it, vi } from "vitest";
import { BACKUP_ATTENTION_KEYS } from "../backup-attention";
import { monitoringPauseOf } from "../monitoring-pause";
import {
  DuplicateReadingError,
  OPERATIONS_PROBES,
  OPERATIONS_SWEEP_TASK,
  registerOperationsSweep,
  type SweepState,
  UnownedReadingError,
} from "../operations-sweep";
import { UPDATE_ATTENTION_KEYS } from "../update-attention";
import { createSweepHarness, fixedProbe, memoryStore, throwingProbe } from "./sweep-harness";

const registerPeriodicTask = vi.hoisted(() => vi.fn());
vi.mock("../scheduler", () => ({ registerPeriodicTask }));
const createWatchdogHooks = vi.hoisted(() =>
  vi.fn(() => ({ prefixes: [], afterProbes: async () => {} })),
);
vi.mock("../operations-watchdog", () => ({ createWatchdogHooks }));

const rule = { raiseAfter: 3, clearAfter: 3 };
const item = {
  key: "service-unhealthy:valhalla",
  severity: "warning",
  source: "operations",
  title: "Service valhalla is unhealthy",
} as const;
const bad = { key: item.key, kind: "bad", rule, item } as const;
const good = { key: item.key, kind: "good", rule } as const;
const X = { key: "x:1", severity: "warning", source: "operations", title: "X" } as const;

describe("runOperationsSweep", () => {
  it("keeps counts and items of a probe that throws, and runs the others", async () => {
    const harness = createSweepHarness({
      items: ["storage-low:data"],
      observations: [{ key: "storage-low:data", badCount: 1, goodCount: 0 }],
    });
    await harness.run([
      throwingProbe(["storage-low:"]),
      fixedProbe([{ key: "x:1", kind: "bad", rule: { raiseAfter: 1, clearAfter: 1 }, item: X }]),
    ]);
    expect(harness.observation("storage-low:data")).toMatchObject({ badCount: 1 });
    expect(harness.store.items.has("storage-low:data")).toBe(true);
    expect(harness.raised).toEqual([X]);
    expect(harness.resolved).toEqual([]);
  });

  it("resolves an item whose subject is gone at once and removes its row", async () => {
    const harness = createSweepHarness({
      items: ["service-unhealthy:removed"],
      observations: [{ key: "service-unhealthy:removed", badCount: 5, goodCount: 0 }],
    });
    await harness.run([fixedProbe([], ["service-unhealthy:removed"])]);
    expect(harness.resolved).toEqual(["service-unhealthy:removed"]);
    expect(harness.observation("service-unhealthy:removed")).toBeUndefined();
  });

  it("survives a restart: a second run from stored state raises the same input and resolves nothing", async () => {
    const store = memoryStore();
    await createSweepHarness({ store }).runTimes(3, [fixedProbe([bad])]);
    const after = createSweepHarness({ store, items: [item.key] });
    await after.run([fixedProbe([])]);
    expect(after.resolved).toEqual([]);
    expect(store.observations.get(item.key)).toMatchObject({ badCount: 3 });
    await after.run([fixedProbe([bad])]);
    expect(after.raised).toEqual([item]);
  });

  it("resolves after the clear count and deletes the row", async () => {
    const harness = createSweepHarness({
      items: [item.key],
      observations: [{ key: item.key, badCount: 4, goodCount: 0 }],
    });
    await harness.runTimes(2, [fixedProbe([good])]);
    expect(harness.resolved).toEqual([]);
    expect(harness.observation(item.key)).toMatchObject({ goodCount: 2 });
    await harness.run([fixedProbe([good])]);
    expect(harness.resolved).toEqual([item.key]);
    expect(harness.observation(item.key)).toBeUndefined();
  });

  it("writes no row for a healthy subject", async () => {
    const harness = createSweepHarness({});
    await harness.run([fixedProbe([good])]);
    expect(harness.store.observations.size).toBe(0);
  });

  it("refuses two readings for one key in one run", async () => {
    await expect(
      createSweepHarness({}).run([fixedProbe([bad, { key: item.key, kind: "data", data: {} }])]),
    ).rejects.toThrow(DuplicateReadingError);
  });

  it("refuses a reading for a key another probe already read", async () => {
    await expect(
      createSweepHarness({}).run([fixedProbe([bad]), fixedProbe([good])]),
    ).rejects.toThrow(DuplicateReadingError);
  });

  it("refuses readings and gone keys outside the probe's own prefixes", async () => {
    const outside = {
      name: "outside",
      prefixes: ["storage-low:"],
      run: async () => ({ readings: [bad], gone: [] }),
    };
    await expect(createSweepHarness({}).run([outside])).rejects.toThrow(UnownedReadingError);
    const backup = {
      name: "backup",
      prefixes: ["service-unhealthy:"],
      run: async () => ({ readings: [], gone: ["backup-stale"] }),
    };
    await expect(createSweepHarness({}).run([backup])).rejects.toThrow(UnownedReadingError);
  });

  it("refuses a bad reading whose item names another key", async () => {
    const mismatched = { ...bad, item: { ...item, key: "service-unhealthy:other" } };
    await expect(createSweepHarness({}).run([fixedProbe([mismatched])])).rejects.toThrow(
      UnownedReadingError,
    );
  });

  it("logs and keeps the first reading outside tests", async () => {
    const vitest = process.env.VITEST;
    delete process.env.VITEST;
    try {
      const harness = createSweepHarness({
        observations: [{ key: item.key, badCount: 2, goodCount: 0 }],
      });
      await harness.run([fixedProbe([bad, good])]);
      expect(harness.raised).toEqual([item]);
      expect(harness.observation(item.key)).toMatchObject({ badCount: 3, goodCount: 0 });
    } finally {
      process.env.VITEST = vitest;
    }
  });

  it("keeps the row of a key no probe returned", async () => {
    const harness = createSweepHarness({
      items: [item.key],
      observations: [{ key: item.key, badCount: 7, goodCount: 0, data: { a: 1 } }],
    });
    await harness.run([fixedProbe([], [], "empty")]);
    expect(harness.observation(item.key)).toMatchObject({ badCount: 7, data: { a: 1 } });
    expect(harness.resolved).toEqual([]);
  });

  it("hands the hook the state after this run's writes and raises, and reads the hook's prefixes", async () => {
    const seen: SweepState[] = [];
    const contexts: unknown[] = [];
    const harness = createSweepHarness({
      items: ["service-watchdog-exhausted:x"],
      observations: [{ key: item.key, badCount: 2, goodCount: 0 }],
    });
    await harness.run([fixedProbe([bad], [], "service")], {
      prefixes: ["service-watchdog-exhausted:"],
      afterProbes: async (context, outputs, after) => {
        contexts.push(context.observations.get(item.key));
        expect([...outputs.keys()]).toEqual(["service"]);
        seen.push(after);
      },
    });
    expect(seen[0]?.observations.get(item.key)).toMatchObject({ badCount: 3 });
    expect([...(seen[0]?.itemKeys ?? [])].sort()).toEqual([
      item.key,
      "service-watchdog-exhausted:x",
    ]);
    expect(contexts[0]).toMatchObject({ badCount: 2 });
  });

  it("removes resolved items and deleted rows from the hook's state", async () => {
    const seen: SweepState[] = [];
    const harness = createSweepHarness({
      items: [item.key, "service-unhealthy:removed"],
      observations: [
        { key: item.key, badCount: 0, goodCount: 2 },
        { key: "service-unhealthy:removed", badCount: 3, goodCount: 0 },
      ],
    });
    await harness.run([fixedProbe([good], ["service-unhealthy:removed"])], {
      prefixes: [],
      afterProbes: async (_context, _outputs, after) => {
        seen.push(after);
      },
    });
    expect([...(seen[0]?.itemKeys ?? [])]).toEqual([]);
    expect([...(seen[0]?.observations.keys() ?? [])]).toEqual([]);
  });

  it("hands probes the pause, the deployment mode and the stored state", async () => {
    const contexts: unknown[] = [];
    const harness = createSweepHarness({
      pause: { paused: true, since: new Date(0) },
      selfHosted: false,
      items: ["service-unhealthy:a", "storage-low:b"],
      observations: [{ key: "service-unhealthy:a", badCount: 1, goodCount: 0 }],
    });
    await harness.run([
      {
        name: "service",
        prefixes: ["service-unhealthy:"],
        run: async (context) => {
          contexts.push({
            paused: context.pause.paused,
            selfHosted: context.selfHosted,
            observations: [...context.observations.keys()],
            itemKeys: [...context.itemKeys],
          });
          return { readings: [], gone: [] };
        },
      },
    ]);
    expect(contexts).toEqual([
      {
        paused: true,
        selfHosted: false,
        observations: ["service-unhealthy:a"],
        itemKeys: ["service-unhealthy:a"],
      },
    ]);
  });
});

describe("runOperationsSweep failures and deadlines", () => {
  const Y = { ...X, key: "y:1", title: "Y" } as const;
  const once = { raiseAfter: 1, clearAfter: 1 };

  it("goes on with the next key when a raise fails, and keeps the failed key's count", async () => {
    const harness = createSweepHarness({ failingKeys: ["x:1"] });
    await harness.run([
      fixedProbe([
        { key: "x:1", kind: "bad", rule: once, item: X },
        { key: "x:2", kind: "bad", rule: once, item: { ...X, key: "x:2" } },
      ]),
      fixedProbe([{ key: "y:1", kind: "bad", rule: once, item: Y }]),
    ]);
    expect(harness.raised.map((input) => input.key)).toEqual(["x:2", "y:1"]);
    expect(harness.observation("x:1")).toMatchObject({ badCount: 1 });
  });

  it("resolves before forgetting, so a failed resolve keeps the clear count", async () => {
    const store = memoryStore();
    const failing = createSweepHarness({
      store,
      failingKeys: [item.key],
      items: [item.key],
      observations: [{ key: item.key, badCount: 0, goodCount: 2 }],
    });
    await failing.run([fixedProbe([good])]);
    expect(store.items.has(item.key)).toBe(true);
    // The row is left as it was, so the next good reading clears again.
    expect(store.observations.get(item.key)).toMatchObject({ goodCount: 2 });
    const healthy = createSweepHarness({ store });
    await healthy.run([fixedProbe([good])]);
    expect(healthy.resolved).toEqual([item.key]);
    expect(store.observations.has(item.key)).toBe(false);
  });

  it("finishes the run when the hook throws", async () => {
    const harness = createSweepHarness({});
    await expect(
      harness.run([fixedProbe([{ key: "x:1", kind: "bad", rule: once, item: X }])], {
        prefixes: [],
        afterProbes: async () => {
          throw new Error("hook failed");
        },
      }),
    ).resolves.toBeUndefined();
    expect(harness.raised).toEqual([X]);
  });

  it("runs no probe and no hook once the signal is aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const run = vi.fn(async () => ({ readings: [], gone: [] }));
    const afterProbes = vi.fn(async () => {});
    await createSweepHarness({ signal: controller.signal }).run(
      [{ name: "probe", prefixes: ["x:"], run }],
      { prefixes: [], afterProbes },
    );
    expect(run).not.toHaveBeenCalled();
    expect(afterProbes).not.toHaveBeenCalled();
  });

  it("drops the readings of a probe that returns after the deadline", async () => {
    const controller = new AbortController();
    const later = vi.fn(async () => ({ readings: [], gone: [] }));
    const afterProbes = vi.fn(async () => {});
    const harness = createSweepHarness({
      signal: controller.signal,
      items: ["x:gone"],
      observations: [{ key: "x:gone", badCount: 1, goodCount: 0 }],
    });
    await harness.run(
      [
        {
          name: "slow",
          prefixes: ["x:"],
          run: async () => {
            controller.abort();
            return {
              readings: [{ key: "x:1", kind: "bad", rule: once, item: X }],
              gone: ["x:gone"],
            };
          },
        },
        { name: "later", prefixes: ["y:"], run: later },
      ],
      { prefixes: [], afterProbes },
    );
    expect(harness.raised).toEqual([]);
    expect(harness.resolved).toEqual([]);
    expect(harness.observation("x:1")).toBeUndefined();
    expect(harness.observation("x:gone")).toMatchObject({ badCount: 1 });
    expect(later).not.toHaveBeenCalled();
    expect(afterProbes).not.toHaveBeenCalled();
  });

  it("gives an empty prefix no keys", async () => {
    const harness = createSweepHarness({
      items: ["backup-stale"],
      observations: [{ key: "backup-stale", badCount: 1, goodCount: 0 }],
    });
    const contexts: unknown[] = [];
    const everything = {
      name: "everything",
      prefixes: [""],
      run: async (context: { itemKeys: ReadonlySet<string> }) => {
        contexts.push([...context.itemKeys]);
        return { readings: [], gone: ["backup-stale"] };
      },
    };
    await expect(harness.run([everything])).rejects.toThrow(UnownedReadingError);
    expect(contexts).toEqual([[]]);
    expect(harness.resolved).toEqual([]);
  });
});

describe("operations probe prefixes", () => {
  // Keys other sources raise and resolve themselves; the sweep must never own them.
  const siblingKeys = [
    ...Object.values(UPDATE_ATTENTION_KEYS),
    ...Object.values(BACKUP_ATTENTION_KEYS),
    "backup-restored",
  ];

  it("own no key or key prefix of another source, in either direction", () => {
    for (const prefix of OPERATIONS_PROBES.flatMap((probe) => probe.prefixes)) {
      expect(prefix).not.toBe("");
      for (const sibling of siblingKeys) {
        expect(sibling.startsWith(prefix), `${prefix} covers ${sibling}`).toBe(false);
        expect(prefix.startsWith(sibling), `${sibling} covers ${prefix}`).toBe(false);
      }
    }
  });
});

describe("monitoringPauseOf", () => {
  const job = (overrides: Record<string, unknown>) => ({
    type: "backup.operation.run",
    status: "running",
    payload: { operation: "restore" },
    result: null,
    startedAt: new Date("2026-12-01T10:00:00.000Z"),
    createdAt: new Date("2026-12-01T09:00:00.000Z"),
    ...overrides,
  });

  it("pauses for the jobs pausesMonitoring accepts, since the earliest start", () => {
    expect(
      monitoringPauseOf([
        job({ startedAt: new Date("2026-12-01T11:00:00.000Z") }),
        job({ status: "cancel_pending", startedAt: new Date("2026-12-01T10:30:00.000Z") }),
        job({
          type: "backup.operation.run",
          payload: { operation: "create" },
          startedAt: new Date("2026-12-01T08:00:00.000Z"),
        }),
      ]),
    ).toEqual({ paused: true, since: new Date("2026-12-01T10:30:00.000Z") });
  });

  it("does not pause for checks, queued jobs or jobs that need recovery", () => {
    expect(
      monitoringPauseOf([
        job({ type: "system.update", payload: { operation: "check" } }),
        job({ status: "queued" }),
        job({ result: { observation: { reason: "recovery_required" } } }),
      ]),
    ).toEqual({ paused: false, since: null });
  });

  it("falls back to the creation time of a job without a start", () => {
    expect(monitoringPauseOf([job({ startedAt: null })])).toEqual({
      paused: true,
      since: new Date("2026-12-01T09:00:00.000Z"),
    });
  });
});

describe("registerOperationsSweep", () => {
  it("registers the sweep every minute with every operations probe and the watchdog", () => {
    registerOperationsSweep();
    expect(registerPeriodicTask).toHaveBeenCalledWith(
      expect.objectContaining({ name: "operations-sweep", intervalMs: 60_000 }),
    );
    expect(createWatchdogHooks).toHaveBeenCalledTimes(1);
    expect(createWatchdogHooks).toHaveBeenCalledWith();
    expect(OPERATIONS_SWEEP_TASK).toBe("operations-sweep");
    expect(OPERATIONS_PROBES.map((probe) => probe.name)).toEqual([
      "agent",
      "services",
      "storage",
      "jobs",
      "integrations",
      "certificate",
      "notifications",
    ]);
  });
});
