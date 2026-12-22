import type {
  HostIntegrationContext,
  ProviderHealthHandle,
  TransitProvider,
} from "@openmapx/integration-framework";
import {
  createMockIntegrationContext,
  fakeHttpClient,
} from "@openmapx/integration-framework/testing";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import { freshnessNow } from "@openmapx/mobility-core/freshness";
import { withAttribution } from "@openmapx/mobility-core/result";
import type { Departure, TripPlan } from "@openmapx/mobility-core/transit";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setup as setupIRail } from "../../transit-irail/index.js";
import { setup as setupRis } from "../../transit-ris-routing/index.js";
import tflStops from "../../transit-tfl/__fixtures__/stop-points.json";
import { setup as setupTfl } from "../../transit-tfl/index.js";
import { createTransitOrchestrator } from "../orchestrator.js";

const ATTR: Attribution[] = [{ sourceId: "test", name: "Test" }];

function makeProvider(overrides: Partial<TransitProvider>): TransitProvider {
  return {
    id: "test-provider",
    prefix: "tp:",
    coverage: { all: true },
    priority: 5,
    role: "enrichment",
    attribution: ATTR,
    capabilities: {
      stops: {
        lookup: true,
        nearby: false,
        bbox: false,
        search: false,
        infrastructure: false,
        platforms: false,
        timetable: false,
      },
      departures: true,
      arrivals: false,
      routes: { lookup: false, forStop: false, stops: false, geometry: false },
      planning: false,
      vehicleJourney: false,
      vehiclePositions: false,
      alerts: { byStop: false, byRoute: false, byBbox: false },
      facilities: false,
    },
    healthCheck: async () => ({ status: "up" }),
    ...overrides,
  };
}

function makeCtx(
  providers: TransitProvider[],
  health: Pick<ProviderHealthHandle, "isHealthy">,
): HostIntegrationContext {
  return {
    providerHealth: {
      isHealthy: health.isHealthy,
      recordSuccess: () => Promise.resolve(),
      recordFailure: () => Promise.resolve(),
      getSnapshot: () =>
        Promise.resolve({
          state: "healthy",
          successCount: 0,
          failureCount: 0,
          countedFailureCount: 0,
          consecutiveSuccesses: 0,
          consecutiveFailures: 0,
          windowFailureRate: null,
          emaLatencyMs: 0,
          lastSuccessAt: null,
          lastFailureAt: null,
          lastFailureOutcome: null,
          lastOperatorMessage: null,
          retryAt: null,
          ownsHalfOpenProbe: false,
        }),
    } as ProviderHealthHandle,
    getProviderOrder: () => [],
    getIntegrationsByDomain: (domain: string) => {
      if (domain !== "transit") return [];
      return [{ id: "transit-test", providers: new Map([["transit", providers]]) }];
    },
  } as unknown as HostIntegrationContext;
}

describe("orchestrator prefix routing honours provider health", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("skips an unhealthy provider and reports unavailability when no alternative matches", async () => {
    const departures = vi
      .fn()
      .mockResolvedValue(
        withAttribution(
          [{ tripId: "tp:trip-1" }] as Departure[],
          ATTR,
          freshnessNow({ hasRealtimeData: true }),
        ),
      );
    const provider = makeProvider({ getDepartures: departures });
    const ctx = makeCtx([provider], { isHealthy: () => Promise.resolve(false) });
    const orchestrator = createTransitOrchestrator(ctx);

    await expect(orchestrator.getDepartures("tp:stop-1", 30)).rejects.toThrow(
      "Transit timetable source unavailable",
    );
    expect(departures).not.toHaveBeenCalled();
  });

  it.each(["getDepartures", "getArrivals"] as const)(
    "%s preserves provider failure as an error, not an empty schedule",
    async (method) => {
      const provider = makeProvider({
        getDepartures: vi.fn(async () => {
          throw new Error("upstream credential details");
        }),
        getArrivals: vi.fn(async () => {
          throw new Error("upstream credential details");
        }),
      });
      const api = createTransitOrchestrator(makeCtx([provider], { isHealthy: async () => true }));
      await expect(api[method]("tp:stop-1", 30)).rejects.toThrow(
        "Transit timetable source unavailable",
      );
    },
  );

  it("falls through to the next healthy provider sharing the same prefix", async () => {
    const winnerDepartures = vi
      .fn()
      .mockResolvedValue(
        withAttribution(
          [{ tripId: "tp:trip-from-backup" }] as Departure[],
          ATTR,
          freshnessNow({ hasRealtimeData: true }),
        ),
      );
    const broken = makeProvider({
      id: "broken",
      prefix: "tp:",
      priority: 1,
      getDepartures: vi.fn(),
    });
    const winner = makeProvider({
      id: "winner",
      prefix: "tp:",
      priority: 2,
      getDepartures: winnerDepartures,
    });
    const isHealthy = vi.fn().mockImplementation(async (id: string) => id !== "broken");
    const ctx = makeCtx([broken, winner], { isHealthy });
    const orchestrator = createTransitOrchestrator(ctx);

    const res = await orchestrator.getDepartures("tp:stop-1", 30);

    expect(broken.getDepartures).not.toHaveBeenCalled();
    expect(winnerDepartures).toHaveBeenCalledOnce();
    expect(res.data).toEqual([{ tripId: "tp:trip-from-backup", contributors: ATTR }]);
  });

  it("uses the only matching provider when it is healthy", async () => {
    const departures = vi
      .fn()
      .mockResolvedValue(
        withAttribution(
          [{ tripId: "tp:trip-ok" }] as Departure[],
          ATTR,
          freshnessNow({ hasRealtimeData: true }),
        ),
      );
    const provider = makeProvider({ getDepartures: departures });
    const ctx = makeCtx([provider], { isHealthy: () => Promise.resolve(true) });
    const orchestrator = createTransitOrchestrator(ctx);

    const res = await orchestrator.getDepartures("tp:stop-1", 30);

    expect(departures).toHaveBeenCalledOnce();
    expect(res.data).toEqual([{ tripId: "tp:trip-ok", contributors: ATTR }]);
  });
});

describe("orchestrator hard planning capability selection", () => {
  const plan: TripPlan = {
    from: { name: "A", lat: 1, lng: 1 },
    to: { name: "B", lat: 2, lng: 2 },
    itineraries: [
      { duration: 1, startTime: "a", endTime: "b", transfers: 0, walkDistance: 0, legs: [] },
    ],
  };

  it("skips an equal-priority provider that cannot honor a hard constraint", async () => {
    const incapablePlan = vi.fn();
    const capablePlan = vi.fn().mockResolvedValue(withAttribution([plan], ATTR, freshnessNow()));
    const incapable = makeProvider({
      id: "incapable",
      capabilities: { ...makeProvider({}).capabilities, planning: true },
      planTrip: incapablePlan,
    });
    const capable = makeProvider({
      id: "capable",
      capabilities: {
        ...makeProvider({}).capabilities,
        planning: true,
        planningFeatures: {
          maxTransfers: true,
          transferBuffer: true,
          wheelchairRequired: true,
          bikeTransport: true,
          elevation: true,
          rentalFilters: true,
          detailedTransfers: true,
          paging: true,
          refresh: true,
        },
      },
      planTrip: capablePlan,
    });
    const orchestrator = createTransitOrchestrator(
      makeCtx([incapable, capable], { isHealthy: () => Promise.resolve(true) }),
    );
    const result = await orchestrator.planTrip({
      from: { lat: 1, lng: 1 },
      to: { lat: 2, lng: 2 },
      maxTransfers: 1,
    });
    expect(incapablePlan).not.toHaveBeenCalled();
    expect(capablePlan).toHaveBeenCalledOnce();
    expect(result.data).not.toBeNull();
  });

  const rentalPlanner = (id: string, factor: "CAR" | "BICYCLE") =>
    makeProvider({
      id,
      role: id === "bikes" ? "baseline" : "fallback",
      planningMetadata: { source: id, instance: id, datasetEpoch: id, rentalFormFactors: [factor] },
      capabilities: {
        ...makeProvider({}).capabilities,
        planning: true,
        planningFeatures: {
          chaining: true,
          maxTransfers: true,
          transferBuffer: true,
          wheelchairRequired: true,
          bikeTransport: true,
          elevation: true,
          rentalFilters: true,
          detailedTransfers: true,
          paging: true,
          refresh: true,
        },
      },
      planTrip: vi.fn().mockResolvedValue(withAttribution([plan], ATTR, freshnessNow())),
    });
  const carRequest = {
    from: { lat: 1, lng: 1 },
    to: { lat: 2, lng: 2 },
    capabilityEpoch: "cars",
    rentalFilters: {
      direct: {
        formFactors: ["CAR" as const],
        source: "cars",
        instance: "cars",
        datasetEpoch: "cars",
      },
    },
  };
  it("skips a rental planner that cannot serve the requested vehicle", async () => {
    const local = rentalPlanner("bikes", "BICYCLE");
    const hosted = rentalPlanner("cars", "CAR");
    const orchestrator = createTransitOrchestrator(
      makeCtx([local, hosted], { isHealthy: async () => true }),
    );
    await orchestrator.planTrip(carRequest, 3);
    expect(local.planTrip).not.toHaveBeenCalled();
    expect(hosted.planTrip).toHaveBeenCalledOnce();
  });
  it("uses the fallback inventory for vehicle types but never transfers scoped IDs", async () => {
    const local = rentalPlanner("bikes", "CAR");
    const hosted = rentalPlanner("cars", "CAR");
    const unavailable = vi.fn().mockRejectedValue(new Error("offline"));
    local.planTrip = unavailable;
    const orchestrator = createTransitOrchestrator(
      makeCtx([local, hosted], { isHealthy: async () => true }),
    );
    const localFilter = {
      ...carRequest.rentalFilters.direct,
      source: "bikes",
      instance: "bikes",
      datasetEpoch: "bikes",
    };
    const request = {
      ...carRequest,
      capabilityEpoch: "bikes",
      rentalFilters: { direct: localFilter },
    };
    const answer = await orchestrator.planTrip(request, 3);
    expect(answer.data).not.toBeNull();
    expect(unavailable).toHaveBeenCalledOnce();
    expect(hosted.planTrip).toHaveBeenCalledWith(carRequest);
    const scoped = {
      ...request,
      rentalFilters: { direct: { ...localFilter, providerIds: ["local-only"] } },
    };
    await expect(orchestrator.planTrip(scoped, 3)).resolves.toMatchObject({ data: null });
    expect(hosted.planTrip).toHaveBeenCalledOnce();
  });

  it("does not send inventory-specific IDs to a planner with no declared inventory", async () => {
    const local = { ...rentalPlanner("bikes", "CAR"), planningMetadata: undefined };
    const hosted = rentalPlanner("cars", "CAR");
    const orchestrator = createTransitOrchestrator(
      makeCtx([local, hosted], { isHealthy: async () => true }),
    );
    const scoped = {
      ...carRequest,
      rentalFilters: { direct: { ...carRequest.rentalFilters.direct, groupIds: ["car-group"] } },
    };
    await orchestrator.planTrip(scoped);
    expect(local.planTrip).not.toHaveBeenCalled();
    expect(hosted.planTrip).toHaveBeenCalledWith(scoped);
  });

  it("distinguishes a cooling chain planner from a missing capability", async () => {
    const hosted = rentalPlanner("cars", "CAR");
    const plain = makeProvider({ planTrip: vi.fn() });
    const orchestrator = createTransitOrchestrator(
      makeCtx([plain, hosted], { isHealthy: async (id) => id !== hosted.id }),
    );
    await expect(orchestrator.planTrip(carRequest, 3)).resolves.toMatchObject({ data: null });
    expect(plain.planTrip).not.toHaveBeenCalled();
    expect(hosted.planTrip).not.toHaveBeenCalled();
  });

  it("rejects instead of silently dropping unsupported constraints", async () => {
    const provider = makeProvider({
      capabilities: { ...makeProvider({}).capabilities, planning: true },
      planTrip: vi.fn(),
    });
    const orchestrator = createTransitOrchestrator(
      makeCtx([provider], { isHealthy: () => Promise.resolve(true) }),
    );
    await expect(
      orchestrator.planTrip({
        from: { lat: 1, lng: 1 },
        to: { lat: 2, lng: 2 },
        wheelchairRequired: true,
      }),
    ).rejects.toMatchObject({ capabilities: ["wheelchairRequired"] });
  });

  it("selects the baseline independently of registration order", async () => {
    const baselinePlan = vi.fn().mockResolvedValue(withAttribution([plan], ATTR, freshnessNow()));
    const regionalPlan = vi.fn().mockResolvedValue(withAttribution([plan], ATTR, freshnessNow()));
    const baseline = makeProvider({
      id: "local",
      role: "baseline",
      priority: 50,
      capabilities: { ...makeProvider({}).capabilities, planning: true },
      planTrip: baselinePlan,
    });
    const regional = makeProvider({
      id: "regional",
      role: "regional",
      priority: 1,
      capabilities: { ...makeProvider({}).capabilities, planning: true },
      planTrip: regionalPlan,
    });

    for (const providers of [
      [regional, baseline],
      [baseline, regional],
    ]) {
      const orchestrator = createTransitOrchestrator(
        makeCtx(providers, { isHealthy: () => Promise.resolve(true) }),
      );
      await orchestrator.planTrip({ from: { lat: 1, lng: 1 }, to: { lat: 2, lng: 2 } });
    }

    expect(baselinePlan).toHaveBeenCalledTimes(2);
    expect(regionalPlan).not.toHaveBeenCalled();
  });

  it("treats a healthy baseline empty result as authoritative", async () => {
    const baselinePlan = vi.fn().mockResolvedValue(withAttribution([], ATTR, freshnessNow()));
    const fallbackPlan = vi.fn().mockResolvedValue(withAttribution([plan], ATTR, freshnessNow()));
    const orchestrator = createTransitOrchestrator(
      makeCtx(
        [
          makeProvider({
            id: "hosted",
            role: "fallback",
            capabilities: { ...makeProvider({}).capabilities, planning: true },
            planTrip: fallbackPlan,
          }),
          makeProvider({
            id: "local",
            role: "baseline",
            capabilities: { ...makeProvider({}).capabilities, planning: true },
            planTrip: baselinePlan,
          }),
        ],
        { isHealthy: () => Promise.resolve(true) },
      ),
    );

    const result = await orchestrator.planTrip({
      from: { lat: 1, lng: 1 },
      to: { lat: 2, lng: 2 },
    });

    expect(result.data?.itineraries).toEqual([]);
    expect(fallbackPlan).not.toHaveBeenCalled();
  });

  it("falls back after a baseline transport failure", async () => {
    const baselinePlan = vi.fn().mockRejectedValue(new Error("local unavailable"));
    const fallbackPlan = vi.fn().mockResolvedValue(withAttribution([plan], ATTR, freshnessNow()));
    const orchestrator = createTransitOrchestrator(
      makeCtx(
        [
          makeProvider({
            id: "local",
            role: "baseline",
            capabilities: { ...makeProvider({}).capabilities, planning: true },
            planTrip: baselinePlan,
          }),
          makeProvider({
            id: "hosted",
            role: "fallback",
            capabilities: { ...makeProvider({}).capabilities, planning: true },
            planTrip: fallbackPlan,
          }),
        ],
        { isHealthy: () => Promise.resolve(true) },
      ),
    );

    const result = await orchestrator.planTrip({
      from: { lat: 1, lng: 1 },
      to: { lat: 2, lng: 2 },
    });

    expect(result.data?.itineraries).toHaveLength(1);
    expect(fallbackPlan).toHaveBeenCalledOnce();
  });
});

describe("orchestrator route-network provider policy", () => {
  it("propagates zoom and does not fan out after a baseline empty result", async () => {
    const localRoutes = vi.fn().mockResolvedValue(withAttribution([], ATTR, freshnessNow()));
    const hostedRoutes = vi.fn().mockResolvedValue(withAttribution([], ATTR, freshnessNow()));
    const orchestrator = createTransitOrchestrator(
      makeCtx(
        [
          makeProvider({ id: "hosted", role: "fallback", getRoutesInBbox: hostedRoutes }),
          makeProvider({ id: "local", role: "baseline", getRoutesInBbox: localRoutes }),
        ],
        { isHealthy: () => Promise.resolve(true) },
      ),
    );

    const result = await orchestrator.getRoutesInBbox([13, 52, 14, 53], 14);

    expect(result.data).toEqual([]);
    expect(localRoutes).toHaveBeenCalledWith([13, 52, 14, 53], 14);
    expect(hostedRoutes).not.toHaveBeenCalled();
  });

  it("uses hosted routes only after a local transport failure", async () => {
    const localRoutes = vi.fn().mockRejectedValue(new Error("offline"));
    const hostedRoutes = vi.fn().mockResolvedValue(withAttribution([], ATTR, freshnessNow()));
    const orchestrator = createTransitOrchestrator(
      makeCtx(
        [
          makeProvider({ id: "local", role: "baseline", getRoutesInBbox: localRoutes }),
          makeProvider({ id: "hosted", role: "fallback", getRoutesInBbox: hostedRoutes }),
        ],
        { isHealthy: () => Promise.resolve(true) },
      ),
    );

    await orchestrator.getRoutesInBbox([13, 52, 14, 53], 12);

    expect(localRoutes).toHaveBeenCalledOnce();
    expect(hostedRoutes).toHaveBeenCalledOnce();
  });
});

it("keeps a real SDK HTTP failure unavailable while the provider health cache is healthy", async () => {
  const { createMotisInstance } = await import("@openmapx/mobility-core/motis-client");
  const { refreshTrip } = await import("../../transit-motis/adapter");
  const instance = createMotisInstance({
    baseUrl: "http://motis.test",
    prefix: "ms:",
    provider: "ms",
  });
  instance.client.setConfig({
    fetch: async () => Response.json({ error: "temporary upstream failure" }, { status: 503 }),
  });
  const provider = makeProvider({
    capabilities: {
      ...makeProvider({}).capabilities,
      planningFeatures: { refresh: true } as never,
    },
    refreshTrip: async (params) =>
      withAttribution(await refreshTrip(instance, params.itineraryId), ATTR, freshnessNow()),
  });
  const orchestrator = createTransitOrchestrator(
    makeCtx([provider], { isHealthy: async () => true }),
  );
  expect(
    await orchestrator.refreshTrip(
      { integrationId: "transit-test", providerId: provider.id },
      { itineraryId: "bound-id", datasetEpoch: "epoch" },
    ),
  ).toEqual({ status: "unavailable" });
});

it.each(["absent", "unsupported", "disabled"])(
  "ends ordinary refresh when its provider is %s",
  async (reason) => {
    const refresh = vi.fn(async () => withAttribution(null, ATTR, freshnessNow()));
    const provider = makeProvider({
      capabilities: {
        ...makeProvider({}).capabilities,
        planningFeatures: { refresh: reason !== "unsupported" } as never,
      },
      refreshTrip: refresh,
    });
    const ctx = makeCtx(reason === "absent" ? [] : [provider], { isHealthy: async () => false });
    if (reason === "disabled")
      Object.assign(ctx, {
        getDisallowedSourceIds: async () => new Set(["test"]),
        getProviderOrder: () => [],
        getIntegrationsByDomain: () => [
          {
            id: "transit-test",
            manifest: { dataSources: [{ sourceId: "test" }] },
            providers: new Map([["transit", [provider]]]),
          },
        ],
      });
    expect(
      await createTransitOrchestrator(ctx).refreshTrip(
        { integrationId: "transit-test", providerId: provider.id },
        { itineraryId: "bound", datasetEpoch: "e" },
      ),
    ).toMatchObject({ status: "gone" });
    expect(refresh).not.toHaveBeenCalled();
  },
);
it("never sends a refresh for an unloaded planner to another planner", async () => {
  const refresh = vi.fn(async () => withAttribution({ id: "trip" } as never, ATTR, freshnessNow()));
  const other = makeProvider({
    id: "transit-other",
    prefix: "other:",
    capabilities: {
      ...makeProvider({}).capabilities,
      planningFeatures: { refresh: true } as never,
    },
    refreshTrip: refresh,
  });
  const orchestrator = createTransitOrchestrator(makeCtx([other], { isHealthy: async () => true }));
  expect(
    await orchestrator.refreshTrip(
      { integrationId: "transit-test", providerId: "transit-removed" },
      { itineraryId: "bound", datasetEpoch: "e" },
    ),
  ).toMatchObject({ status: "gone", result: { data: null } });
  expect(refresh).not.toHaveBeenCalled();
});

it("discards refresh data if the planner was unloaded while the call ran", async () => {
  let loaded = true;
  const provider = makeProvider({
    capabilities: {
      ...makeProvider({}).capabilities,
      planningFeatures: { refresh: true } as never,
    },
    refreshTrip: async () => {
      loaded = false;
      return withAttribution({ id: "trip" } as never, ATTR, freshnessNow());
    },
  });
  const ctx = makeCtx([provider], { isHealthy: async () => true });
  Object.assign(ctx, {
    getIntegrationsByDomain: (domain: string) =>
      domain === "transit" && loaded
        ? [{ id: "transit-test", providers: new Map([["transit", [provider]]]) }]
        : [],
  });
  expect(
    await createTransitOrchestrator(ctx).refreshTrip(
      { integrationId: "transit-test", providerId: provider.id },
      { itineraryId: "bound", datasetEpoch: "e" },
    ),
  ).toMatchObject({ status: "gone", result: { data: null } });
});

it("discards ordinary refresh data if the source becomes disallowed during acquisition", async () => {
  let disabled = false;
  const provider = makeProvider({
    capabilities: {
      ...makeProvider({}).capabilities,
      planningFeatures: { refresh: true } as never,
    },
    refreshTrip: async () => {
      disabled = true;
      return withAttribution({ id: "trip" } as never, ATTR, freshnessNow());
    },
  });
  const ctx = makeCtx([provider], { isHealthy: async () => true });
  Object.assign(ctx, {
    getDisallowedSourceIds: async () => new Set(disabled ? ["test"] : []),
    getProviderOrder: () => [],
    getIntegrationsByDomain: () => [
      {
        id: "transit-test",
        manifest: { dataSources: [{ sourceId: "test" }] },
        providers: new Map([["transit", [provider]]]),
      },
    ],
  });
  expect(
    await createTransitOrchestrator(ctx).refreshTrip(
      { integrationId: "transit-test", providerId: provider.id },
      { itineraryId: "bound", datasetEpoch: "e" },
    ),
  ).toMatchObject({ status: "gone", result: { data: null } });
});

describe("regional transit", () => {
  const area = {
    outer: [
      [
        [6, 47],
        [15, 47],
        [15, 55],
        [6, 55],
        [6, 47],
      ],
    ],
    exclusions: [
      [
        [8, 48],
        [8.001, 48],
        [8.001, 54],
        [8, 54],
        [8, 48],
      ],
    ],
  } as const;
  const answer = () => vi.fn().mockResolvedValue(withAttribution([], ATTR, freshnessNow()));
  function engine(id: string, local: boolean) {
    return makeProvider({
      id,
      prefix: `${id}:`,
      role: local ? "baseline" : "fallback",
      getCoverage: () => (local ? [area] : undefined),
      planTrip: answer(),
      getStopsInBbox: answer(),
      getRoutesInBbox: answer(),
      getVehicleRadar: answer(),
    });
  }
  const api = (...providers: TransitProvider[]) =>
    createTransitOrchestrator(makeCtx(providers, { isHealthy: async () => true }));
  const crossing = { from: { lng: 7, lat: 50 }, to: { lng: 9, lat: 50 } };
  it("tries hosted timetables after an in-extract empty and first for a gap or Tokyo", async () => {
    const local = engine("ms", true),
      hosted = engine("mo", false);
    hosted.planTrip = vi
      .fn()
      .mockResolvedValue(withAttribution([{ itineraries: [{ legs: [] }] }], ATTR, freshnessNow()));
    const service = api(local, hosted);
    for (const request of [
      { ...crossing, to: { lng: 7.5, lat: 50 } },
      crossing,
      { from: { lng: 139, lat: 35 }, to: { lng: 139.1, lat: 35.1 } },
    ]) {
      expect(await service.planTrip(request)).toMatchObject({
        planner: { providerId: "mo" },
        data: { provider: "mo" },
      });
    }
    expect(local.planTrip).toHaveBeenCalledOnce();
    expect(hosted.planTrip).toHaveBeenCalledTimes(3);
  });
  it("counts a broken coverage getter as a failure and still calls the next planner", async () => {
    const local = engine("ms", true),
      hosted = engine("mo", false);
    local.getCoverage = () => {
      throw new Error("unavailable boundary");
    };
    hosted.planTrip = vi
      .fn()
      .mockResolvedValue(withAttribution([{ itineraries: [{ legs: [] }] }], ATTR, freshnessNow()));
    const ctx = makeCtx([local, hosted], { isHealthy: async () => true });
    if (!ctx.providerHealth) throw new Error("expected health recorder");
    const failures = vi.spyOn(ctx.providerHealth, "recordFailure");
    const service = createTransitOrchestrator(ctx);
    expect((await service.planTrip(crossing)).planner?.providerId).toBe("mo");
    await service.getStopsInBbox([7, 49, 9, 51]);
    expect(local.planTrip).not.toHaveBeenCalled();
    expect(local.getStopsInBbox).not.toHaveBeenCalled();
    expect(hosted.getStopsInBbox).toHaveBeenCalledOnce();
    expect(failures).toHaveBeenCalledTimes(2);
  });
  it("credits only the planner answering the crossing, including its itinerary", async () => {
    const hosted = engine("mo", false);
    const receipts = [{ sourceId: "cloud", name: "Hosted" }];
    hosted.planTrip = vi.fn().mockResolvedValue(
      withAttribution(
        [
          {
            from: crossing.from,
            to: crossing.to,
            itineraries: [
              {
                duration: 1,
                startTime: "a",
                endTime: "b",
                transfers: 0,
                walkDistance: 0,
                legs: [],
              },
            ],
          },
        ],
        receipts,
        freshnessNow(),
      ),
    );
    const result = await api(engine("ms", true), hosted).planTrip(crossing);
    expect(result.planner?.providerId).toBe("mo");
    expect(result.attributions).toEqual(receipts);
    expect(result.data?.itineraries[0]?.contributors).toEqual(receipts);
  });
  it("marks the regional plan after a hosted failure", async () => {
    const local = engine("ms", true),
      hosted = engine("mo", false);
    hosted.planTrip = vi.fn().mockRejectedValueOnce(new Error("down"));
    expect(await api(local, hosted).planTrip(crossing)).toMatchObject({
      planner: { providerId: "ms" },
      freshness: { isPartial: true },
    });
  });
  it.each(["getStopsInBbox", "getRoutesInBbox", "getVehicleRadar"] as const)(
    "checks all of the %s viewport, even with no ring vertex in it",
    async (method) => {
      const local = engine("ms", true),
        hosted = engine("mo", false);
      const service = api(local, hosted);
      await service[method]([7, 49, 7.5, 51]);
      expect(hosted[method]).toHaveBeenCalledOnce();
      vi.mocked(hosted[method] as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
        withAttribution(
          [{ id: "mo:1", name: "Main", provider: "mo", lat: 50, lng: 7, modes: [] }],
          ATTR,
          freshnessNow(),
        ),
      );
      await service[method]([7, 49, 9, 51]);
      expect(hosted[method]).toHaveBeenCalledTimes(2);
      expect(local[method]).toHaveBeenCalledOnce();
      expect(await api(local)[method]([7, 49, 9, 51])).toMatchObject({
        freshness: { isPartial: true },
      });
    },
  );
});

describe("hosted transit adapters with discovery rectangles", () => {
  function adapter(setup: typeof setupIRail, http: ReturnType<typeof fakeHttpClient>) {
    let registered: TransitProvider | undefined;
    const ctx = createMockIntegrationContext({
      config: { apiKey: "fixture", clientId: "fixture" },
      http,
    });
    setup({
      ...ctx,
      registerTransitProvider(p) {
        registered = p;
      },
      upstreamRuntime: { admitSharedRequest: async () => ({ allowed: true }) } as never,
    });
    if (!registered) throw new Error("missing provider");
    return registered;
  }
  it.each([
    {
      name: "iRail declining BUS in Brussels",
      setup: setupIRail,
      from: { lat: 50.85, lng: 4.35 },
      modes: ["BUS"],
      calls: 0,
    },
    {
      name: "RIS failing in Berlin",
      setup: setupRis,
      from: { lat: 52.5, lng: 13.4 },
      modes: undefined,
      calls: 1,
    },
  ])("continues after $name", async ({ setup, from, modes, calls }) => {
    const transport = vi.fn(async () => {
      throw new Error("transport failure");
    });
    const first = adapter(setup, fakeHttpClient(transport));
    const backup = makeProvider({
      role: "fallback",
      planTrip: vi
        .fn()
        .mockResolvedValue(
          withAttribution([{ from, to: from, itineraries: [{ legs: [] }] }], ATTR, freshnessNow()),
        ),
    });
    const api = createTransitOrchestrator(
      makeCtx([first, backup], { isHealthy: async () => true }),
    );
    const attempt = vi.spyOn(first, "planTrip");
    const result = await api.planTrip({ from, to: { ...from, lng: from.lng + 0.02 }, modes });
    expect(attempt).toHaveBeenCalledOnce();
    expect(transport).toHaveBeenCalledTimes(calls);
    expect(result.planner?.providerId).toBe(backup.id);
  });
  it("includes the second provider across London when TfL caps nearby at 1 km", async () => {
    const urls: string[] = [];
    const first = adapter(
      setupTfl,
      fakeHttpClient(async ({ url }) => {
        urls.push(url);
        return JSON.stringify(tflStops);
      }),
    );
    const nearby = vi.fn().mockResolvedValue(
      withAttribution(
        [
          {
            id: "other:outside",
            name: "Outside TfL radius",
            provider: "other",
            lat: 51.48,
            lng: -0.1,
            modes: ["bus"],
          },
        ],
        ATTR,
        freshnessNow(),
      ),
    );
    const backup = makeProvider({
      id: "zz-backup",
      priority: 10,
      getStopsNearby: nearby,
      getStopsInBbox: nearby,
    });
    const api = createTransitOrchestrator(
      makeCtx([first, backup], { isHealthy: async () => true }),
    );
    const result = await api.getStopsInBbox([-0.18, 51.47, -0.08, 51.54]);
    expect(result.data.map((stop) => stop.id)).toEqual(
      expect.arrayContaining(["tfl:940GZZLUOXC", "other:outside"]),
    );
    expect(urls[0]).toContain("radius=1000");
    expect(nearby).toHaveBeenCalledOnce();
  });
});

it("keeps local MOTIS available when hosted Transitous is forbidden", async () => {
  const planner = (id: string) =>
    makeProvider({
      id,
      capabilities: { ...makeProvider({}).capabilities, planning: true },
    });
  const local = planner("transit-motis-local");
  const hosted = planner("transit-motis-transitous");
  const unknown = planner("unclassified");
  const providers = [local, hosted, unknown];
  const ctx = makeCtx(providers, { isHealthy: async () => true });
  const denied = new Set(["transitous"]);
  Object.assign(ctx, {
    getDisallowedSourceIds: async () => denied,
    getIntegrationsByDomain: () => [
      {
        id: "transit-motis",
        manifest: { dataSources: [{ sourceId: "motis" }, { sourceId: "transitous" }] },
        providers: new Map([["transit", providers]]),
      },
    ],
  });
  const orchestrator = createTransitOrchestrator(ctx);
  expect(await orchestrator.planningProviders()).toEqual([local]);
  denied.add("motis");
  expect(await orchestrator.planningProviders()).toEqual([]);
  denied.delete("transitous");
  expect(await orchestrator.planningProviders()).toEqual([hosted]);
});
