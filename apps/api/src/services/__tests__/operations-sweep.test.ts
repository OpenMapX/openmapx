import { describe, expect, it, vi } from "vitest";
import {
  DuplicateReadingError,
  monitoringPauseOf,
  OPERATIONS_PROBES,
  OPERATIONS_SWEEP_TASK,
  registerOperationsSweep,
  type SweepState,
  UnownedReadingError,
} from "../operations-sweep";
import { createSweepHarness, fixedProbe, memoryStore, throwingProbe } from "./sweep-harness";

const registerPeriodicTask = vi.hoisted(() => vi.fn());
vi.mock("../scheduler", () => ({ registerPeriodicTask }));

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

describe("monitoringPauseOf", () => {
  const job = (overrides: Record<string, unknown>) => ({
    type: "system.update",
    status: "running",
    payload: { operation: "apply" },
    result: null,
    startedAt: new Date("2026-12-01T10:00:00.000Z"),
    createdAt: new Date("2026-12-01T09:00:00.000Z"),
    ...overrides,
  });

  it("pauses for the jobs pausesMonitoring accepts, since the earliest start", () => {
    expect(
      monitoringPauseOf([
        job({ startedAt: new Date("2026-12-01T11:00:00.000Z") }),
        job({ type: "system.revert", startedAt: new Date("2026-12-01T10:30:00.000Z") }),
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
        job({ payload: { operation: "check" } }),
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
  it("registers the sweep every minute with no probes yet", () => {
    registerOperationsSweep();
    expect(registerPeriodicTask).toHaveBeenCalledWith(
      expect.objectContaining({ name: "operations-sweep", intervalMs: 60_000 }),
    );
    expect(OPERATIONS_SWEEP_TASK).toBe("operations-sweep");
    expect(OPERATIONS_PROBES).toEqual([]);
  });
});
