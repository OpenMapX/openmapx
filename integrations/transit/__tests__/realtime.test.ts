import type {
  HostIntegrationContext,
  RealtimeProvider,
  TransitProvider,
  TripUpdate,
} from "@openmapx/integration-framework";
import type { Freshness } from "@openmapx/mobility-core/freshness";
import type { MobilityResult } from "@openmapx/mobility-core/result";
import type { Departure } from "@openmapx/mobility-core/transit";
import { describe, expect, it, vi } from "vitest";
import { createTransitOrchestrator } from "../orchestrator.js";
import { __testing, enrichDeparturesWithRealtime } from "../realtime.js";

const { applyDelta, isAlreadyRealtime, providerMatches } = __testing;

function fresh(extra?: Partial<Freshness>): Freshness {
  return {
    fetchedAt: "2026-05-22T08:00:00Z",
    hasRealtimeData: false,
    isStale: false,
    ...extra,
  };
}

function dep(partial: Partial<Departure> & { tripId: string }): Departure {
  return {
    route: {
      id: "ms:route-1",
      shortName: "S1",
      longName: "",
      mode: "rail",
      color: undefined,
    },
    headsign: "Berlin Hbf",
    scheduledAt: "2026-05-22T08:00:00Z",
    ...partial,
  };
}

function makeProvider(overrides: Partial<RealtimeProvider> = {}): RealtimeProvider {
  return {
    id: "live-transit-motis",
    coverage: { all: true },
    priority: 10,
    attribution: [{ sourceId: "motis-rt", name: "MOTIS GTFS-RT Pass-through" }],
    capabilities: {
      vehiclePositions: false,
      alerts: { byStop: false, byRoute: false, byBbox: false },
      tripUpdates: true,
    },
    ...overrides,
  };
}

function makeCtx(
  providers: RealtimeProvider[],
  schedule?: Pick<TransitProvider, "getArrivals" | "getDepartures">,
): HostIntegrationContext {
  return {
    getProviderOrder: () => [],
    getIntegrationsByDomain: (domain: string) => {
      if (domain === "transit" && schedule) {
        const provider = {
          id: "schedule",
          prefix: "ms:",
          role: "baseline",
          priority: 1,
          ...schedule,
        };
        return [{ id: "schedule", providers: new Map([["transit", [provider]]]) }];
      }
      if (domain !== "live-transit") return [];
      return [
        {
          providers: new Map([["live-transit", providers]]),
        },
      ];
    },
  } as unknown as HostIntegrationContext;
}

const timed = async <T>(
  _id: string,
  _method: string,
  fn: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> => {
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    return { ok: false, error };
  }
};

describe("realtime at a stop with a five-minute dwell", () => {
  const timetable = [{ sourceId: "schedule", name: "Schedule" }];
  const live = [{ sourceId: "live", name: "Live" }];
  const tripId = "ms:trip-1";
  const arrival = dep({ tripId });
  const departure = dep({ tripId, scheduledAt: "2026-05-22T08:05:00Z" });
  const timing = { tripId, expectedAt: "2026-05-22T08:07:00Z", delaySeconds: 120 };
  const schedule = {
    getArrivals: async () => ({ data: [arrival], attributions: timetable, freshness: fresh() }),
    getDepartures: async () => ({ data: [departure], attributions: timetable, freshness: fresh() }),
  };

  it("uses a departure prediction only on the departure board", async () => {
    const rt = makeProvider({
      getTripUpdate: async () => ({ data: timing, attributions: live, freshness: fresh() }),
    });
    const api = createTransitOrchestrator(makeCtx([rt], schedule));
    const arrivals = await api.getArrivals("ms:s", 30);
    expect(arrivals.data[0]).toMatchObject(arrival);
    expect(arrivals.data[0]?.expectedAt).toBeUndefined();
    expect(arrivals.data[0]?.delaySeconds).toBeUndefined();
    expect(arrivals.attributions).toEqual(timetable);
    expect(arrivals.freshness.hasRealtimeData).toBe(false);
    expect((await api.getDepartures("ms:s", 30)).data[0]).toMatchObject(timing);
  });

  it("keeps batch cancellations and platforms with their credits and preserves native predictions", async () => {
    const native = dep({
      tripId: "ms:trip-2",
      expectedAt: "2026-05-22T08:01:00Z",
      delaySeconds: 60,
    });
    const rt = makeProvider({
      getTripUpdates: async () => ({
        data: { [tripId]: { ...timing, canceled: true, platform: "4" } },
        attributions: live,
        freshness: fresh(),
      }),
    });
    const api = createTransitOrchestrator(
      makeCtx([rt], {
        getArrivals: async () => ({
          data: [arrival, native],
          attributions: timetable,
          freshness: fresh(),
        }),
      }),
    );
    const arrivals = await api.getArrivals("ms:s", 30);
    expect(arrivals.data[0]).toMatchObject({
      canceled: true,
      platform: "4",
      fieldContributors: { canceled: live, platform: live, scheduledAt: timetable },
    });
    expect(arrivals.data[0]?.expectedAt).toBeUndefined();
    expect(arrivals.data[0]?.delaySeconds).toBeUndefined();
    expect(arrivals.data[1]).toMatchObject(native);
    expect(arrivals.attributions).toEqual([...timetable, ...live]);
    expect(arrivals.freshness.hasRealtimeData).toBe(true);
  });
});

describe("enrichDeparturesWithRealtime", () => {
  it("retains scheduled data and labels failed realtime enrichment as incomplete", async () => {
    const base = { data: [dep({ tripId: "ms:trip-1" })], attributions: [], freshness: fresh() };
    const provider = makeProvider({
      getTripUpdate: vi.fn(async () => {
        throw new Error("failure");
      }),
    });
    const out = await enrichDeparturesWithRealtime({ ctx: makeCtx([provider]), timed }, base, {
      stopId: "ms:s",
    });
    expect(out.data).toEqual(base.data);
    expect(out.freshness).toMatchObject({ isPartial: true, hasRealtimeData: false });
  });

  it("does not use static source age for realtime deltas and retains partial metadata", async () => {
    const base = {
      data: [dep({ tripId: "ms:trip-1" })],
      attributions: [],
      freshness: fresh({ dataAsOf: "2026-05-22T08:00:00Z", isPartial: true }),
    };
    const provider = makeProvider({
      getTripUpdate: vi.fn(async () => ({
        data: { tripId: "ms:trip-1", expectedAt: "2026-05-22T08:03:00Z" },
        attributions: [],
        freshness: fresh({ hasRealtimeData: true }),
      })),
    });
    const out = await enrichDeparturesWithRealtime({ ctx: makeCtx([provider]), timed }, base, {
      stopId: "ms:s",
    });
    expect(out.data[0]?.expectedAt).toBe("2026-05-22T08:03:00Z");
    expect(out.freshness).toMatchObject({ isPartial: true, hasRealtimeData: true });
    expect(out.freshness.dataAsOf).toBeUndefined();
  });

  it("returns the base result unchanged when no realtime providers match", async () => {
    const base: MobilityResult<Departure[]> = {
      data: [dep({ tripId: "ms:trip-1" })],
      attributions: [{ sourceId: "transitous", name: "Transitous" }],
      freshness: fresh(),
    };
    const ctx = makeCtx([]);
    const out = await enrichDeparturesWithRealtime({ ctx, timed }, base, {
      stopId: "ms:DE:8000105",
    });
    expect(out).toBe(base);
  });

  it("skips departures that already carry realtime fields", async () => {
    const getTripUpdate = vi.fn();
    const provider = makeProvider({ getTripUpdate });
    const ctx = makeCtx([provider]);
    const base: MobilityResult<Departure[]> = {
      data: [dep({ tripId: "ms:trip-1", expectedAt: "2026-05-22T08:02:00Z", delaySeconds: 120 })],
      attributions: [],
      freshness: fresh({ hasRealtimeData: true }),
    };
    const out = await enrichDeparturesWithRealtime({ ctx, timed }, base, {
      stopId: "ms:DE:8000105",
    });
    expect(out).toBe(base);
    expect(getTripUpdate).not.toHaveBeenCalled();
  });

  it("makes zero enrichment calls for MOTIS realtime-merged on-time departures", async () => {
    const getTripUpdate = vi.fn();
    const getTripUpdates = vi.fn();
    const provider = makeProvider({ getTripUpdate, getTripUpdates });
    const base: MobilityResult<Departure[]> = {
      data: Array.from({ length: 10 }, (_, index) =>
        dep({
          tripId: `ms:trip-${index}`,
          provenance: {
            baselineSource: "motis",
            instance: "local",
            datasetEpoch: "epoch-1",
            realtimeCompleteness: "merged",
            observedAt: "2026-05-22T08:00:00Z",
          },
        }),
      ),
      attributions: [],
      freshness: fresh({ hasRealtimeData: true }),
    };

    const out = await enrichDeparturesWithRealtime({ ctx: makeCtx([provider]), timed }, base, {
      stopId: "ms:s",
    });

    expect(out).toBe(base);
    expect(getTripUpdate).not.toHaveBeenCalled();
    expect(getTripUpdates).not.toHaveBeenCalled();
  });

  it("deduplicates duplicate trip identities into one batch lookup", async () => {
    const getTripUpdates = vi.fn().mockResolvedValue({
      data: { "ms:trip-1": { tripId: "ms:trip-1", delaySeconds: 60 } },
      attributions: [],
      freshness: fresh({ hasRealtimeData: true }),
    });
    const provider = makeProvider({ getTripUpdate: undefined, getTripUpdates });
    const base: MobilityResult<Departure[]> = {
      data: [dep({ tripId: "ms:trip-1" }), dep({ tripId: "ms:trip-1" })],
      attributions: [],
      freshness: fresh(),
    };

    const out = await enrichDeparturesWithRealtime({ ctx: makeCtx([provider]), timed }, base, {
      stopId: "ms:s",
    });

    expect(getTripUpdates).toHaveBeenCalledOnce();
    expect(getTripUpdates).toHaveBeenCalledWith(["ms:trip-1"], "ms:s");
    expect(out.data.every((departure) => departure.delaySeconds === 60)).toBe(true);
  });

  it("bounds non-batch enrichment concurrency to four calls", async () => {
    let active = 0;
    let maxActive = 0;
    const getTripUpdate = vi.fn(async (tripId: string) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active -= 1;
      return {
        data: { tripId, delaySeconds: 30 },
        attributions: [],
        freshness: fresh({ hasRealtimeData: true }),
      };
    });
    const provider = makeProvider({ getTripUpdate });
    const base: MobilityResult<Departure[]> = {
      data: Array.from({ length: 10 }, (_, index) => dep({ tripId: `ms:trip-${index}` })),
      attributions: [],
      freshness: fresh(),
    };

    await enrichDeparturesWithRealtime({ ctx: makeCtx([provider]), timed }, base, {
      stopId: "ms:s",
    });

    expect(getTripUpdate).toHaveBeenCalledTimes(10);
    expect(maxActive).toBeLessThanOrEqual(4);
  });

  it("applies a TripUpdate delta and flips freshness.hasRealtimeData", async () => {
    const delta: TripUpdate = {
      tripId: "ms:trip-1",
      expectedAt: "2026-05-22T08:02:30Z",
      delaySeconds: 150,
      platform: "7",
    };
    const provider = makeProvider({
      getTripUpdate: vi.fn().mockResolvedValue({
        data: delta,
        attributions: [{ sourceId: "motis-rt", name: "MOTIS GTFS-RT Pass-through" }],
        freshness: fresh({ hasRealtimeData: true }),
      }),
    });
    const ctx = makeCtx([provider]);
    const base: MobilityResult<Departure[]> = {
      data: [dep({ tripId: "ms:trip-1" })],
      attributions: [{ sourceId: "transitous", name: "Transitous" }],
      freshness: fresh(),
    };
    const out = await enrichDeparturesWithRealtime({ ctx, timed }, base, {
      stopId: "ms:DE:8000105",
    });
    expect(out.data[0]).toMatchObject({
      tripId: "ms:trip-1",
      expectedAt: "2026-05-22T08:02:30Z",
      delaySeconds: 150,
      platform: "7",
    });
    expect(out.freshness.hasRealtimeData).toBe(true);
    expect(out.attributions.map((a) => a.sourceId).sort()).toEqual(["motis-rt", "transitous"]);
  });

  it("propagates a cancellation delta", async () => {
    const provider = makeProvider({
      getTripUpdate: vi.fn().mockResolvedValue({
        data: { tripId: "ms:trip-1", canceled: true } satisfies TripUpdate,
        attributions: [],
        freshness: fresh({ hasRealtimeData: true }),
      }),
    });
    const ctx = makeCtx([provider]);
    const base: MobilityResult<Departure[]> = {
      data: [dep({ tripId: "ms:trip-1" })],
      attributions: [],
      freshness: fresh(),
    };
    const out = await enrichDeparturesWithRealtime({ ctx, timed }, base, {
      stopId: "ms:DE:8000105",
    });
    expect(out.data[0]?.canceled).toBe(true);
    expect(out.freshness.hasRealtimeData).toBe(true);
  });

  it("stops at the first provider that produces a useful delta", async () => {
    const winner = vi.fn().mockResolvedValue({
      data: { tripId: "ms:trip-1", delaySeconds: 60 } satisfies TripUpdate,
      attributions: [],
      freshness: fresh({ hasRealtimeData: true }),
    });
    const loser = vi.fn().mockResolvedValue({
      data: null,
      attributions: [],
      freshness: fresh(),
    });
    const p1 = makeProvider({ id: "rt-a", priority: 1, getTripUpdate: winner });
    const p2 = makeProvider({ id: "rt-b", priority: 2, getTripUpdate: loser });
    const ctx = makeCtx([p2, p1]); // unsorted on purpose; helper must sort by priority

    const base: MobilityResult<Departure[]> = {
      data: [dep({ tripId: "ms:trip-1" })],
      attributions: [],
      freshness: fresh(),
    };
    await enrichDeparturesWithRealtime({ ctx, timed }, base, { stopId: "ms:s" });
    expect(winner).toHaveBeenCalledOnce();
    expect(loser).not.toHaveBeenCalled();
  });

  it("ignores providers without tripUpdates capability", async () => {
    const noop = vi.fn();
    const provider = makeProvider({
      capabilities: {
        vehiclePositions: false,
        alerts: { byStop: false, byRoute: false, byBbox: false },
        tripUpdates: false,
      },
      getTripUpdate: noop,
    });
    const ctx = makeCtx([provider]);
    const base: MobilityResult<Departure[]> = {
      data: [dep({ tripId: "ms:trip-1" })],
      attributions: [],
      freshness: fresh(),
    };
    const out = await enrichDeparturesWithRealtime({ ctx, timed }, base, { stopId: "ms:s" });
    expect(out).toBe(base);
    expect(noop).not.toHaveBeenCalled();
  });

  it("skips bbox-scoped providers when no bbox hint is given", async () => {
    const getTripUpdate = vi.fn();
    const provider = makeProvider({
      coverage: { bbox: [13, 52, 14, 53] },
      getTripUpdate,
    });
    const ctx = makeCtx([provider]);
    const base: MobilityResult<Departure[]> = {
      data: [dep({ tripId: "ms:trip-1" })],
      attributions: [],
      freshness: fresh(),
    };
    const out = await enrichDeparturesWithRealtime({ ctx, timed }, base, { stopId: "ms:s" });
    expect(out).toBe(base);
    expect(getTripUpdate).not.toHaveBeenCalled();
  });

  it("ignores bbox-scoped providers whose coverage does not overlap the hint", async () => {
    const getTripUpdate = vi.fn();
    const provider = makeProvider({
      coverage: { bbox: [13, 52, 14, 53] }, // Berlin
      getTripUpdate,
    });
    const ctx = makeCtx([provider]);
    const base: MobilityResult<Departure[]> = {
      data: [dep({ tripId: "ms:trip-1" })],
      attributions: [],
      freshness: fresh(),
    };
    const out = await enrichDeparturesWithRealtime({ ctx, timed }, base, {
      stopId: "ms:s",
      bbox: [10, 47, 11, 48], // Munich-ish, no overlap
    });
    expect(out).toBe(base);
    expect(getTripUpdate).not.toHaveBeenCalled();
  });
});

describe("realtime internals", () => {
  it("applyDelta returns false when nothing changes", () => {
    const d = dep({ tripId: "ms:trip", expectedAt: "2026-05-22T08:02:00Z", delaySeconds: 120 });
    const changed = applyDelta(d, {
      tripId: "ms:trip",
      expectedAt: "2026-05-22T08:02:00Z",
      delaySeconds: 120,
    });
    expect(changed).toBe(false);
  });

  it("isAlreadyRealtime detects each realtime field independently", () => {
    expect(isAlreadyRealtime(dep({ tripId: "x" }))).toBe(false);
    expect(isAlreadyRealtime(dep({ tripId: "x", expectedAt: "now" }))).toBe(true);
    expect(isAlreadyRealtime(dep({ tripId: "x", delaySeconds: 0 }))).toBe(true);
    expect(isAlreadyRealtime(dep({ tripId: "x", canceled: true }))).toBe(true);
  });

  it("providerMatches respects coverage and capabilities", () => {
    const stub = vi.fn();
    const allMatch = makeProvider({ getTripUpdate: stub });
    const bboxMatch = makeProvider({ coverage: { bbox: [10, 50, 11, 51] }, getTripUpdate: stub });
    const noCap = makeProvider({
      getTripUpdate: stub,
      capabilities: {
        vehiclePositions: false,
        alerts: { byStop: false, byRoute: false, byBbox: false },
        tripUpdates: false,
      },
    });
    const noMethod = makeProvider({ getTripUpdate: undefined });

    expect(providerMatches(allMatch, undefined)).toBe(true);
    expect(providerMatches(bboxMatch, undefined)).toBe(false);
    expect(providerMatches(bboxMatch, [10.5, 50.5, 10.6, 50.6])).toBe(true);
    expect(providerMatches(bboxMatch, [20, 60, 21, 61])).toBe(false);
    expect(providerMatches(noCap, undefined)).toBe(false);
    expect(providerMatches(noMethod, undefined)).toBe(false);
  });
});

it.each(["batch empty", "batch no-op", "single null", "single no-op"])(
  "preserves declared partial coverage for %s realtime responses",
  async (mode) => {
    const base = { data: [dep({ tripId: "ms:trip-1" })], attributions: [], freshness: fresh() };
    const metadata = fresh({ hasRealtimeData: true, isPartial: true });
    const batchUpdates: Record<string, TripUpdate | null> =
      mode === "batch empty" ? {} : { "ms:trip-1": { tripId: "ms:trip-1" } };
    const provider = makeProvider(
      mode.startsWith("batch")
        ? {
            getTripUpdates: async () => ({
              data: batchUpdates,
              attributions: [],
              freshness: metadata,
            }),
          }
        : {
            getTripUpdate: async () => ({
              data: mode === "single null" ? null : { tripId: "ms:trip-1" },
              attributions: [],
              freshness: metadata,
            }),
          },
    );
    const out = await enrichDeparturesWithRealtime({ ctx: makeCtx([provider]), timed }, base, {
      stopId: "ms:s",
    });
    expect(out.data).toEqual(base.data);
    expect(out.freshness).toMatchObject({ isPartial: true, hasRealtimeData: false });
  },
);

it("asks live-transit sources in the operator's order before their priority", async () => {
  const asked: string[] = [];
  const source = (id: string, priority: number) =>
    makeProvider({
      id,
      priority,
      getTripUpdates: vi.fn(async (ids: string[]) => {
        asked.push(id);
        return {
          data: Object.fromEntries(
            ids.map((tripId): [string, TripUpdate] => [tripId, { tripId, delaySeconds: 60 }]),
          ),
          attributions: [],
          freshness: fresh(),
        };
      }),
    });
  const integrations = [
    { id: "live-transit-motis", providers: new Map([["live-transit", [source("motis", 1)]]]) },
    { id: "live-transit-acme", providers: new Map([["live-transit", [source("acme", 50)]]]) },
  ];
  const ctx = {
    getProviderOrder: (domain: string) => (domain === "live-transit" ? ["live-transit-acme"] : []),
    getIntegrationsByDomain: (domain: string) => (domain === "live-transit" ? integrations : []),
  } as unknown as HostIntegrationContext;
  const base = { data: [dep({ tripId: "ms:trip-1" })], attributions: [], freshness: fresh() };
  await enrichDeparturesWithRealtime({ ctx, timed }, base, { stopId: "ms:s" });
  // The listed source answered every trip, so the higher-priority one is never asked.
  expect(asked).toEqual(["acme"]);
});
