import {
  type ChargingSiteProvider,
  type ChargingSiteQuery,
  createSiteOrchestrator,
  type HostIntegrationContext,
} from "@openmapx/integration-framework";
import { nth } from "@openmapx/integration-framework/testing";
import type { ChargingSite, EnergyTariff } from "@openmapx/mobility-core/ev-charging";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { stubClosureExclusions } from "./__tests__/support/closure-exclusion-stub.js";
import { type ResolvedRoutingProvider, runEvPlan } from "./ev-plan.js";

vi.mock("./closures.js", async (importOriginal) => {
  const { withStubbedClosureExclusions } = await import(
    "./__tests__/support/closure-exclusion-stub.js"
  );
  return withStubbedClosureExclusions(await importOriginal<typeof import("./closures.js")>());
});

const SITE_ID = "oc:feature:nl-ndw-charging:NL-ABC-1";

/** One CCS site mid-route, with one fresh free charge point. */
function chargingSite(over: Partial<ChargingSite> = {}): ChargingSite {
  return {
    id: SITE_ID,
    name: "c1",
    coordinates: [1.35, 50],
    payment: [],
    authentication: [],
    closed: false,
    planned: false,
    evses: [
      {
        key: "e1",
        quantity: 1,
        status: "available",
        statusAt: "2026-10-05T08:00:00Z",
        stale: false,
        capabilities: [],
        parkingRestrictions: [],
        connectors: [
          {
            key: "e1/1",
            standard: "IEC_62196_T2_COMBO",
            current: "dc",
            maxPowerKw: 150,
            tariffIds: [],
            stale: false,
          },
        ],
      },
    ],
    tariffs: [],
    sources: ["ocm-charging"],
    attributions: [{ sourceId: "ocm-charging", name: "Open Charge Map" }],
    ...over,
  };
}

const energyTariff = (id: string, price: number, currency = "EUR"): EnergyTariff => ({
  id,
  currency,
  elements: [{ components: [{ type: "energy", price }] }],
  priceIncludesVat: true,
  sourceId: "nl-ndw-charging",
});

/** A `charging-sites` provider answering every window with these sites. */
function sitesProvider(sites: ChargingSite[] = [chargingSite()], partial?: "area" | "unavailable") {
  return {
    id: "openconditions",
    searchSites: vi.fn().mockResolvedValue(partial ? { sites, partial } : { sites }),
    getSite: vi.fn().mockResolvedValue(null),
  };
}

const chargingDomain = (provider: ReturnType<typeof sitesProvider>) => (d: string) =>
  d === "charging-sites"
    ? [{ id: "openconditions", providers: new Map([["charging-sites", [provider]]]) }]
    : [];

function fakeCtx(overrides: Record<string, unknown> = {}) {
  const cache = { withCache: vi.fn((_k: string, _t: number, fn: () => unknown) => fn()) };
  const baseRoute = {
    distance: 300_000,
    duration: 12_000,
    geometry: Array.from({ length: 7 }, (_, i) => [i * 0.45, 50]),
    legs: [],
    steps: [],
    mode: "driving",
    elevation: undefined,
  };
  const valhalla = {
    id: "valhalla",
    supportsExclusions: true,
    // getRoute returns a DirectionsResult (routes[] + activeRouteIndex), NOT a bare Route.
    getRoute: vi
      .fn()
      .mockResolvedValue({ routes: [baseRoute], activeRouteIndex: 0, waypoints: [] }),
    getMatrix: vi
      .fn()
      .mockImplementation(async (s: unknown[], t: unknown[]) =>
        s.map(() => t.map(() => ({ seconds: 120, km: 2 }))),
      ),
  };
  const evProvider = sitesProvider();
  return {
    log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
    cache,
    // LoadedIntegration shape: { id, providers: Map<domain, unknown[]> }
    getIntegrationsByDomain: chargingDomain(evProvider),
    getProviderOrder: () => [],
    getDisallowedSourceIds: async () => new Set<string>(),
    ...overrides,
    _valhalla: valhalla,
    _evProvider: evProvider,
    _cache: cache,
  };
}

describe("runEvPlan", () => {
  afterEach(() => {
    stubClosureExclusions();
  });

  it("does not cache or claim current road-condition protection without engine proof", async () => {
    const ctx = fakeCtx();
    const getProviders = (): ResolvedRoutingProvider[] => [
      { integrationId: "valhalla", provider: ctx._valhalla },
    ];

    const result = await runEvPlan(ctx as unknown as HostIntegrationContext, getProviders, {
      waypoints: [
        [0, 50],
        [2.7, 50],
      ],
      vehicleId: "tesla:model_3:2024:model_3_long_range",
      socStartPct: 80,
      avoidClosures: false,
    });

    expect(ctx._cache.withCache).not.toHaveBeenCalled();
    expect(result.roadConditionImpact).toMatchObject({
      availability: "unsupported",
      evaluatedAt: expect.any(String),
      validUntil: null,
      reasons: expect.arrayContaining(["unverified_engine_application", "ev_matrix_unprotected"]),
    });
  });

  it("produces a route with a charging stop, availability and acquisition credits", async () => {
    const ctx = fakeCtx();
    const getProviders = (): ResolvedRoutingProvider[] => [
      { integrationId: "valhalla", provider: ctx._valhalla },
    ];
    const result = await runEvPlan(ctx as unknown as HostIntegrationContext, getProviders, {
      waypoints: [
        [0, 50],
        [2.7, 50],
      ],
      vehicleId: "tesla:model_3:2024:model_3_long_range",
      socStartPct: 40,
      socArrivalMinPct: 10,
      socTargetPct: 80,
      ambientTempC: 20,
      avoidClosures: false,
    });
    expect(result.stops.length).toBeGreaterThanOrEqual(1);
    expect(nth(result.stops, 0).station.id).toBe(SITE_ID);
    expect(nth(result.stops, 0).attributions).toEqual([
      { sourceId: "ocm-charging", name: "Open Charge Map" },
    ]);
    expect(nth(result.stops, 0).availability).toEqual({
      available: 1,
      total: 1,
      updatedAt: "2026-10-05T08:00:00Z",
    });
    // getRoute called twice: base + re-route with inserted waypoint
    expect(ctx._valhalla.getRoute).toHaveBeenCalledTimes(2);
    const rerouteWps = nth(ctx._valhalla.getRoute.mock.calls, 1)[0];
    expect(rerouteWps.length).toBe(3); // origin + charger + dest
  });

  it("fails when the route through the charging stops comes back without a route", async () => {
    const ctx = fakeCtx();
    const answerBaseRoute = ctx._valhalla.getRoute.getMockImplementation();
    assert.isDefined(answerBaseRoute, "the fake Valhalla has no base route answer");
    ctx._valhalla.getRoute.mockImplementation(async (waypoints: unknown[]) =>
      waypoints.length > 2
        ? { routes: [], activeRouteIndex: 0, waypoints: [] }
        : answerBaseRoute(waypoints),
    );
    const getProviders = (): ResolvedRoutingProvider[] => [
      { integrationId: "valhalla", provider: ctx._valhalla },
    ];
    await expect(
      runEvPlan(ctx as unknown as HostIntegrationContext, getProviders, {
        waypoints: [
          [0, 50],
          [2.7, 50],
        ],
        vehicleId: "tesla:model_3:2024:model_3_long_range",
        socStartPct: 40,
        socArrivalMinPct: 10,
        socTargetPct: 80,
        ambientTempC: 20,
        avoidClosures: false,
      }),
    ).rejects.toThrow("Routing via the charging stops returned no route");
    expect(ctx._valhalla.getRoute).toHaveBeenCalledTimes(2);
  });

  it("threads closure exclusions into both routing calls", async () => {
    // Route runs along lat=50 from lng 0 to lng 2.7 (same fixture geometry as
    // the other tests), with an exclusion point right on the corridor.
    const closurePoint: [number, number] = [1.35, 50];
    stubClosureExclusions({ points: [closurePoint] });
    const ctx = fakeCtx();

    const getProviders = (): ResolvedRoutingProvider[] => [
      { integrationId: "valhalla", provider: ctx._valhalla },
    ];
    const result = await runEvPlan(ctx as unknown as HostIntegrationContext, getProviders, {
      waypoints: [
        [0, 50],
        [2.7, 50],
      ],
      vehicleId: "tesla:model_3:2024:model_3_long_range",
      socStartPct: 40,
      socArrivalMinPct: 10,
      socTargetPct: 80,
      ambientTempC: 20,
      avoidClosures: true,
    });

    expect(result.stops.length).toBeGreaterThanOrEqual(1);
    expect(ctx._valhalla.getRoute).toHaveBeenCalledTimes(2);
    const baseOpts = nth(ctx._valhalla.getRoute.mock.calls, 0)[2];
    const rerouteOpts = nth(ctx._valhalla.getRoute.mock.calls, 1)[2];
    expect(baseOpts.excludeLocations).toEqual([closurePoint]);
    expect(baseOpts.excludeLocations.length).toBeGreaterThan(0);
    // Same exclusions threaded into BOTH the base route and the re-route.
    expect(rerouteOpts).toEqual({ ...baseOpts, dwellSeconds: rerouteOpts.dwellSeconds });
  });

  it("falls back to a great-circle matrix when getMatrix throws", async () => {
    const ctx = fakeCtx();
    ctx._valhalla.getMatrix = vi.fn().mockRejectedValue(new Error("matrix 404"));
    const getProviders = (): ResolvedRoutingProvider[] => [
      { integrationId: "valhalla", provider: ctx._valhalla },
    ];
    const result = await runEvPlan(ctx as unknown as HostIntegrationContext, getProviders, {
      waypoints: [
        [0, 50],
        [2.7, 50],
      ],
      vehicleId: "tesla:model_3:2024:model_3_long_range",
      socStartPct: 40,
      socArrivalMinPct: 10,
      socTargetPct: 80,
      ambientTempC: 20,
      avoidClosures: false,
    });
    // still produces a plan (or a clean warning) rather than throwing
    expect(result.warnings.length + result.stops.length).toBeGreaterThan(0);
    expect(result.warnings).toContainEqual({ kind: "straight-line-distances" });
  });

  it("says nothing of straight-line distances when the road matrix answered", async () => {
    const ctx = fakeCtx();
    const getProviders = (): ResolvedRoutingProvider[] => [
      { integrationId: "valhalla", provider: ctx._valhalla },
    ];
    const result = await runEvPlan(ctx as unknown as HostIntegrationContext, getProviders, {
      waypoints: [
        [0, 50],
        [2.7, 50],
      ],
      vehicleId: "tesla:model_3:2024:model_3_long_range",
      socStartPct: 40,
      avoidClosures: false,
    });
    expect(result.stops.length).toBeGreaterThanOrEqual(1);
    expect(result.warnings.some((w) => w.kind === "straight-line-distances")).toBe(false);
  });

  it("marks a stop costed on a member or roaming tariff, and not one costed ad hoc", async () => {
    const plan = async (tariff: EnergyTariff) => {
      const ctx = fakeCtx({
        getIntegrationsByDomain: chargingDomain(
          sitesProvider([chargingSite({ tariffs: [tariff] })]),
        ),
      });
      const getProviders = (): ResolvedRoutingProvider[] => [
        { integrationId: "valhalla", provider: ctx._valhalla },
      ];
      return runEvPlan(ctx as unknown as HostIntegrationContext, getProviders, {
        waypoints: [
          [0, 50],
          [2.7, 50],
        ],
        vehicleId: "tesla:model_3:2024:model_3_long_range",
        socStartPct: 40,
        avoidClosures: false,
      });
    };
    const member = await plan({ ...energyTariff("m", 0.29), type: "profile_cheap" });
    expect(nth(member.stops, 0).contractTariff).toBe(true);
    const adHoc = await plan({ ...energyTariff("a", 0.59), type: "ad_hoc" });
    expect(adHoc.stops[0]).not.toHaveProperty("contractTariff");
    const untyped = await plan(energyTariff("u", 0.59));
    expect(untyped.stops[0]).not.toHaveProperty("contractTariff");
  });

  it("omits trip cost when a planned stop has no tariff, even with a home price", async () => {
    // Most German chargers (BNetzA/OSM) publish no tariff. Billing that energy
    // at the home rate would both understate the trip and claim an impossible
    // amount was charged at home, so no cost may be reported at all.
    const ctx = fakeCtx(); // fixture charger carries no tariff
    const getProviders = (): ResolvedRoutingProvider[] => [
      { integrationId: "valhalla", provider: ctx._valhalla },
    ];
    const result = await runEvPlan(ctx as unknown as HostIntegrationContext, getProviders, {
      waypoints: [
        [0, 50],
        [2.7, 50],
      ],
      vehicleId: "tesla:model_3:2024:model_3_long_range",
      socStartPct: 40,
      socArrivalMinPct: 10,
      socTargetPct: 80,
      ambientTempC: 20,
      avoidClosures: false,
      homePricePerKwh: 0.3,
      homeCurrency: "EUR",
    });
    expect(result.stops.length).toBeGreaterThan(0);
    expect(result.stops.every((s) => !s.estimatedCost)).toBe(true);
    expect(result.totals.estimatedCost).toBeUndefined();
    expect(result.totals.energyKwh).toBeGreaterThan(0); // energy is still reported
  });

  it("reports a whole-trip cost estimate when every stop is priced", async () => {
    const ctx = fakeCtx({
      getIntegrationsByDomain: chargingDomain(
        sitesProvider([chargingSite({ tariffs: [energyTariff("t", 0.55)] })]),
      ),
    });
    const getProviders = (): ResolvedRoutingProvider[] => [
      { integrationId: "valhalla", provider: ctx._valhalla },
    ];
    const result = await runEvPlan(ctx as unknown as HostIntegrationContext, getProviders, {
      waypoints: [
        [0, 50],
        [2.7, 50],
      ],
      vehicleId: "tesla:model_3:2024:model_3_long_range",
      socStartPct: 40,
      socArrivalMinPct: 10,
      socTargetPct: 80,
      ambientTempC: 20,
      avoidClosures: false,
      homePricePerKwh: 0.3,
      homeCurrency: "EUR",
    });
    expect(result.stops.every((s) => s.estimatedCost)).toBe(true);
    expect(result.totals.estimatedCost?.currency).toBe("EUR");
    expect(result.totals.estimatedCost?.amount).toBeGreaterThan(0);
    // Public energy is now actually attributed to the public stops.
    expect(result.totals.estimatedCost?.publicKwh).toBeGreaterThan(0);
  });

  it("omits trip cost when no home price is given", async () => {
    const ctx = fakeCtx({
      getIntegrationsByDomain: chargingDomain(
        sitesProvider([chargingSite({ tariffs: [energyTariff("public", 0.55)] })]),
      ),
    });
    const getProviders = (): ResolvedRoutingProvider[] => [
      { integrationId: "valhalla", provider: ctx._valhalla },
    ];
    const result = await runEvPlan(ctx as unknown as HostIntegrationContext, getProviders, {
      waypoints: [
        [0, 50],
        [2.7, 50],
      ],
      vehicleId: "tesla:model_3:2024:model_3_long_range",
      socStartPct: 40,
      ambientTempC: 20,
      avoidClosures: false,
    });
    expect(result.stops.length).toBeGreaterThan(0);
    expect(result.stops.every((stop) => stop.estimatedCost?.currency === "EUR")).toBe(true);
    expect(result.totals.estimatedCost).toBeUndefined();
    expect(result.totals.energyKwh).toBeGreaterThan(0); // energy still shown
  });

  it("reports a per-currency breakdown when a public stop is priced in a foreign currency", async () => {
    const ctx = fakeCtx({
      getIntegrationsByDomain: chargingDomain(
        sitesProvider([chargingSite({ tariffs: [energyTariff("t", 0.55, "CHF")] })]),
      ),
    });
    const getProviders = (): ResolvedRoutingProvider[] => [
      { integrationId: "valhalla", provider: ctx._valhalla },
    ];
    const result = await runEvPlan(ctx as unknown as HostIntegrationContext, getProviders, {
      waypoints: [
        [0, 50],
        [2.7, 50],
      ],
      vehicleId: "tesla:model_3:2024:model_3_long_range",
      socStartPct: 40,
      socArrivalMinPct: 10,
      socTargetPct: 50,
      ambientTempC: 20,
      avoidClosures: false,
      homePricePerKwh: 0.3,
      homeCurrency: "EUR",
    });
    expect(result.stops.length).toBeGreaterThanOrEqual(1);
    expect(nth(result.stops, 0).estimatedCost?.currency).toBe("CHF");
    expect(result.totals.estimatedCost?.currency).toBe("EUR");
    expect(result.totals.estimatedCost?.amount).toBeGreaterThan(0);
    expect(result.totals.estimatedCost?.otherCurrencies).toContainEqual(
      expect.objectContaining({ currency: "CHF", amount: expect.any(Number) }),
    );
    expect(result.totals.estimatedCost?.otherCurrencies?.[0]?.amount).toBeGreaterThan(0);
  });

  it("flags tight-margin when the final route arrives with barely enough charge, and not when it's comfortable", async () => {
    const lowTargetCtx = fakeCtx();
    const getProvidersLow = (): ResolvedRoutingProvider[] => [
      { integrationId: "valhalla", provider: lowTargetCtx._valhalla },
    ];
    const lowResult = await runEvPlan(
      lowTargetCtx as unknown as HostIntegrationContext,
      getProvidersLow,
      {
        waypoints: [
          [0, 50],
          [2.7, 50],
        ],
        vehicleId: "tesla:model_3:2024:model_3_long_range",
        socStartPct: 40,
        socArrivalMinPct: 10,
        socTargetPct: 25,
        ambientTempC: 20,
        avoidClosures: false,
      },
    );
    expect(lowResult.warnings.some((w) => w.kind === "tight-margin")).toBe(true);
    expect(lowResult.warnings.some((w) => w.kind === "unreachable")).toBe(false);

    const highTargetCtx = fakeCtx();
    const getProvidersHigh = (): ResolvedRoutingProvider[] => [
      { integrationId: "valhalla", provider: highTargetCtx._valhalla },
    ];
    const highResult = await runEvPlan(
      highTargetCtx as unknown as HostIntegrationContext,
      getProvidersHigh,
      {
        waypoints: [
          [0, 50],
          [2.7, 50],
        ],
        vehicleId: "tesla:model_3:2024:model_3_long_range",
        socStartPct: 40,
        socArrivalMinPct: 10,
        socTargetPct: 80,
        ambientTempC: 20,
        avoidClosures: false,
      },
    );
    expect(highResult.warnings.some((w) => w.kind === "tight-margin")).toBe(false);
    expect(highResult.warnings.some((w) => w.kind === "unreachable")).toBe(false);
  });

  it("does not call a route tight merely because the arrival reserve is high", async () => {
    // A bigger reserve plans MORE charging, so it must not be the thing that
    // triggers the warning: the band above the reserve is a fixed slice of the
    // pack, not a fraction of the reserve itself.
    const plan = async (socArrivalMinPct: number) => {
      const ctx = fakeCtx();
      const getProviders = (): ResolvedRoutingProvider[] => [
        { integrationId: "valhalla", provider: ctx._valhalla },
      ];
      return runEvPlan(ctx as unknown as HostIntegrationContext, getProviders, {
        waypoints: [
          [0, 50],
          [2.7, 50],
        ],
        vehicleId: "tesla:model_3:2024:model_3_long_range",
        socStartPct: 80,
        socArrivalMinPct,
        socTargetPct: 80,
        ambientTempC: 20,
        avoidClosures: false,
      });
    };

    const cautious = await plan(40);
    const relaxed = await plan(10);
    expect(cautious.warnings.some((w) => w.kind === "unreachable")).toBe(false);
    expect(relaxed.warnings.some((w) => w.kind === "unreachable")).toBe(false);
    // The cautious plan charges at least as much, so it cannot be the tighter one.
    expect(cautious.totals.chargeSeconds).toBeGreaterThanOrEqual(relaxed.totals.chargeSeconds);
    const tight = (r: typeof cautious) => r.warnings.some((w) => w.kind === "tight-margin");
    expect(tight(cautious)).toBe(tight(relaxed));
  });

  it("the planner reads charging-sites providers and passes disallowed sources down", async () => {
    // The provider ignores the hint and still returns the disallowed site: the
    // planner must not plan through it.
    const provider = sitesProvider();
    const ctx = fakeCtx({
      getIntegrationsByDomain: chargingDomain(provider),
      getDisallowedSourceIds: async () => new Set(["ocm-charging"]),
    });
    const getProviders = (): ResolvedRoutingProvider[] => [
      { integrationId: "valhalla", provider: ctx._valhalla },
    ];
    const result = await runEvPlan(ctx as unknown as HostIntegrationContext, getProviders, {
      waypoints: [
        [0, 50],
        [2.7, 50],
      ],
      vehicleId: "tesla:model_3:2024:model_3_long_range",
      socStartPct: 40,
      avoidClosures: false,
    });
    expect(provider.searchSites).toHaveBeenCalled();
    const [bbox, query] = nth(provider.searchSites.mock.calls, 0);
    expect(bbox).toHaveLength(4);
    expect(query).toEqual({ excludedSourceIds: ["ocm-charging"], maxSites: 8000 });
    expect(result.stops).toHaveLength(0);
    expect(result.warnings.some((w) => w.kind === "no-charger-data")).toBe(true);
  });

  it("without a charging provider the plan warns and has no stops", async () => {
    const ctx = fakeCtx({ getIntegrationsByDomain: () => [] });
    const getProviders = (): ResolvedRoutingProvider[] => [
      { integrationId: "valhalla", provider: ctx._valhalla },
    ];
    const result = await runEvPlan(ctx as unknown as HostIntegrationContext, getProviders, {
      waypoints: [
        [0, 50],
        [2.7, 50],
      ],
      vehicleId: "tesla:model_3:2024:model_3_long_range",
      socStartPct: 40,
      avoidClosures: false,
    });
    expect(result.stops).toHaveLength(0);
    expect(result.warnings.some((w) => w.kind === "no-charger-data")).toBe(true);
    // Only the base route was requested: there is nothing to re-route through.
    expect(ctx._valhalla.getRoute).toHaveBeenCalledTimes(1);
  });

  it("a window no charger source answered is not reported as having no chargers", async () => {
    const provider = sitesProvider([]);
    provider.searchSites.mockRejectedValue(new Error("The operation was aborted due to timeout"));
    const ctx = fakeCtx({ getIntegrationsByDomain: chargingDomain(provider) });
    const getProviders = (): ResolvedRoutingProvider[] => [
      { integrationId: "valhalla", provider: ctx._valhalla },
    ];
    const result = await runEvPlan(ctx as unknown as HostIntegrationContext, getProviders, {
      waypoints: [
        [0, 50],
        [2.7, 50],
      ],
      vehicleId: "tesla:model_3:2024:model_3_long_range",
      socStartPct: 40,
      avoidClosures: false,
    });
    expect(result.stops).toHaveLength(0);
    expect(result.warnings.map((w) => w.kind)).toEqual([
      "charger-sources-unavailable",
      "unreachable",
      "partial-charger-data",
    ]);
  });

  it("an empty area answer beside a failed source is not reported as having no chargers", async () => {
    const wide = { ...sitesProvider([], "area"), id: "wide" };
    const down = { ...sitesProvider([]), id: "down" };
    down.searchSites.mockRejectedValue(new Error("down"));
    const ctx = fakeCtx({
      getIntegrationsByDomain: (d: string) =>
        d === "charging-sites"
          ? [{ id: "openconditions", providers: new Map([["charging-sites", [wide, down]]]) }]
          : [],
    });
    // The merged answer reads `area`, not `unavailable`: the failure is not visible in it.
    const merged = await createSiteOrchestrator<
      ChargingSiteProvider,
      ChargingSite,
      ChargingSiteQuery
    >(ctx as unknown as HostIntegrationContext, {
      domain: "charging-sites",
      logPrefix: "test",
      search: { name: "searchSites", run: (p, bbox, query) => p.searchSites(bbox, query) },
      get: { name: "getSite", run: (p, id, query) => p.getSite(id, query) },
    }).search([0, 49.9, 0.1, 50.1]);
    expect(merged).toEqual({ sites: [], partial: "area" });

    const getProviders = (): ResolvedRoutingProvider[] => [
      { integrationId: "valhalla", provider: ctx._valhalla },
    ];
    const result = await runEvPlan(ctx as unknown as HostIntegrationContext, getProviders, {
      waypoints: [
        [0, 50],
        [2.7, 50],
      ],
      vehicleId: "tesla:model_3:2024:model_3_long_range",
      socStartPct: 40,
      avoidClosures: false,
    });
    expect(result.warnings.map((w) => w.kind)).toEqual([
      "charger-sources-unavailable",
      "unreachable",
      "partial-charger-data",
    ]);
  });

  it("a stop credits its sources as the place card does, with only http(s) links", async () => {
    const site = chargingSite({
      attributions: [
        {
          sourceId: "nl-ndw-charging",
          name: "NDW",
          url: "javascript:alert(1)",
          licensing: {
            version: 1,
            bindings: [
              {
                scope: "data",
                subject: "Data",
                license: {
                  kind: "spdx",
                  expression: "CC0-1.0",
                  url: "https://creativecommons.org/publicdomain/zero/1.0/",
                },
              },
            ],
          } as const,
        },
      ],
    });
    const ctx = fakeCtx({ getIntegrationsByDomain: chargingDomain(sitesProvider([site])) });
    const getProviders = (): ResolvedRoutingProvider[] => [
      { integrationId: "valhalla", provider: ctx._valhalla },
    ];
    const result = await runEvPlan(ctx as unknown as HostIntegrationContext, getProviders, {
      waypoints: [
        [0, 50],
        [2.7, 50],
      ],
      vehicleId: "tesla:model_3:2024:model_3_long_range",
      socStartPct: 40,
      avoidClosures: false,
    });
    expect(nth(result.stops, 0)?.attributions).toEqual([
      {
        sourceId: "nl-ndw-charging",
        name: "NDW",
        licensing: {
          version: 1,
          bindings: [
            {
              scope: "data",
              subject: "Data",
              license: {
                kind: "spdx",
                expression: "CC0-1.0",
                url: "https://creativecommons.org/publicdomain/zero/1.0/",
              },
            },
          ],
        } as const,
      },
    ]);
  });

  it("orders charging sites for EV planning by the operator's list", async () => {
    const fromA = sitesProvider([
      chargingSite({ sources: ["a-src"], attributions: [{ sourceId: "a-src", name: "A" }] }),
    ]);
    const fromB = sitesProvider([
      chargingSite({ sources: ["b-src"], attributions: [{ sourceId: "b-src", name: "B" }] }),
    ]);
    const ctx = fakeCtx({
      getIntegrationsByDomain: (d: string) =>
        d === "charging-sites"
          ? [
              { id: "a", providers: new Map([["charging-sites", [fromA]]]) },
              { id: "b", providers: new Map([["charging-sites", [fromB]]]) },
            ]
          : [],
      getProviderOrder: (d: string) => (d === "charging-sites" ? ["b", "a"] : []),
    });
    const getProviders = (): ResolvedRoutingProvider[] => [
      { integrationId: "valhalla", provider: ctx._valhalla },
    ];
    const result = await runEvPlan(ctx as unknown as HostIntegrationContext, getProviders, {
      waypoints: [
        [0, 50],
        [2.7, 50],
      ],
      vehicleId: "tesla:model_3:2024:model_3_long_range",
      socStartPct: 40,
      avoidClosures: false,
    });
    expect(nth(result.stops, 0).station.id).toBe(SITE_ID);
    expect(nth(result.stops, 0).attributions).toEqual([{ sourceId: "b-src", name: "B" }]);
  });

  it("a stop's estimated cost is rounded to cents", async () => {
    const site = chargingSite({ tariffs: [energyTariff("odd", 0.3917)] });
    const ctx = fakeCtx({ getIntegrationsByDomain: chargingDomain(sitesProvider([site])) });
    const getProviders = (): ResolvedRoutingProvider[] => [
      { integrationId: "valhalla", provider: ctx._valhalla },
    ];
    const result = await runEvPlan(ctx as unknown as HostIntegrationContext, getProviders, {
      waypoints: [
        [0, 50],
        [2.7, 50],
      ],
      vehicleId: "tesla:model_3:2024:model_3_long_range",
      socStartPct: 40,
      avoidClosures: false,
    });
    const amounts = result.stops.map((s) => s.estimatedCost?.amount ?? Number.NaN);
    expect(amounts.length).toBeGreaterThan(0);
    for (const amount of amounts) expect(amount).toBe(Math.round(amount * 100) / 100);
  });

  it("logs a failing charger provider once across plans, not once per plan", async () => {
    const provider = sitesProvider([]);
    provider.searchSites.mockRejectedValue(new Error("down"));
    const ctx = fakeCtx({ getIntegrationsByDomain: chargingDomain(provider) });
    const getProviders = (): ResolvedRoutingProvider[] => [
      { integrationId: "valhalla", provider: ctx._valhalla },
    ];
    const args = {
      waypoints: [
        [0, 50],
        [2.7, 50],
      ] as [number, number][],
      vehicleId: "tesla:model_3:2024:model_3_long_range",
      socStartPct: 40,
      avoidClosures: false,
    };
    await runEvPlan(ctx as unknown as HostIntegrationContext, getProviders, args);
    await runEvPlan(ctx as unknown as HostIntegrationContext, getProviders, args);
    expect(ctx.log.warn).toHaveBeenCalledTimes(1);
  });

  it("plans on a partial answer and says so", async () => {
    const ctx = fakeCtx({
      getIntegrationsByDomain: chargingDomain(sitesProvider([chargingSite()], "unavailable")),
    });
    const getProviders = (): ResolvedRoutingProvider[] => [
      { integrationId: "valhalla", provider: ctx._valhalla },
    ];
    const result = await runEvPlan(ctx as unknown as HostIntegrationContext, getProviders, {
      waypoints: [
        [0, 50],
        [2.7, 50],
      ],
      vehicleId: "tesla:model_3:2024:model_3_long_range",
      socStartPct: 40,
      avoidClosures: false,
    });
    expect(result.stops.length).toBeGreaterThanOrEqual(1);
    expect(result.warnings.filter((w) => w.kind === "partial-charger-data")).toHaveLength(1);
  });

  it("the card's tariff summary is the costed tariff, not the first", async () => {
    const site = chargingSite({
      tariffs: [energyTariff("dear", 0.79), energyTariff("cheap", 0.39)],
    });
    const ctx = fakeCtx({ getIntegrationsByDomain: chargingDomain(sitesProvider([site])) });
    const getProviders = (): ResolvedRoutingProvider[] => [
      { integrationId: "valhalla", provider: ctx._valhalla },
    ];
    const result = await runEvPlan(ctx as unknown as HostIntegrationContext, getProviders, {
      waypoints: [
        [0, 50],
        [2.7, 50],
      ],
      vehicleId: "tesla:model_3:2024:model_3_long_range",
      socStartPct: 40,
      avoidClosures: false,
    });
    expect(nth(result.stops, 0).tariffPrice).toEqual({
      amount: 0.39,
      currency: "EUR",
      unit: "kWh",
    });
    expect(nth(result.stops, 0).estimatedCost).toEqual({
      amount: expect.any(Number),
      currency: "EUR",
    });
  });

  it("departAt sets the arrival time the tariffs are matched at", async () => {
    const night: EnergyTariff = {
      id: "t",
      currency: "EUR",
      elements: [
        {
          components: [{ type: "energy", price: 0.29 }],
          restrictions: { startTime: "18:00", endTime: "06:00" },
        },
        { components: [{ type: "energy", price: 0.59 }] },
      ],
      priceIncludesVat: true,
      sourceId: "nl-ndw-charging",
    };
    const plan = async (departAt: string) => {
      const ctx = fakeCtx({
        getIntegrationsByDomain: chargingDomain(
          sitesProvider([chargingSite({ tariffs: [night] })]),
        ),
      });
      const getProviders = (): ResolvedRoutingProvider[] => [
        { integrationId: "valhalla", provider: ctx._valhalla },
      ];
      return runEvPlan(ctx as unknown as HostIntegrationContext, getProviders, {
        waypoints: [
          [0, 50],
          [2.7, 50],
        ],
        vehicleId: "tesla:model_3:2024:model_3_long_range",
        socStartPct: 40,
        departAt,
        avoidClosures: false,
      });
    };
    expect(nth((await plan("2026-10-05T20:00")).stops, 0).tariffPrice?.amount).toBe(0.29);
    expect(nth((await plan("2026-10-05T08:00")).stops, 0).tariffPrice?.amount).toBe(0.59);
  });
});

it("carries the selected charger acquisition receipt into the stop and station preview", async () => {
  const receipt = {
    sourceId: "charger",
    name: "Acquired charger",
    attributionText: "Original mandatory notice",
  };
  const ctx = fakeCtx({
    getIntegrationsByDomain: chargingDomain(
      sitesProvider([chargingSite({ attributions: [receipt] })]),
    ),
  });
  const result = await runEvPlan(
    ctx as unknown as HostIntegrationContext,
    () => [{ integrationId: "valhalla", provider: ctx._valhalla }],
    {
      waypoints: [
        [0, 50],
        [2.7, 50],
      ],
      vehicleId: "tesla:model_3:2024:model_3_long_range",
      socStartPct: 40,
      avoidClosures: false,
    },
  );
  expect(nth(result.stops, 0).contributors).toEqual([receipt]);
  expect(nth(result.stops, 0).station.contributors).toEqual([receipt]);
  receipt.attributionText = "Changed metadata";
  expect(nth(result.stops, 0).contributors?.[0]?.attributionText).toBe("Original mandatory notice");
});

it("projects selected connector receipts without borrowing an unused connector supplier", async () => {
  const a = { sourceId: "station", name: "Station" };
  const c = { sourceId: "chosen", name: "Chosen connector" };
  const d = { sourceId: "unused", name: "Unused connector" };
  const site = chargingSite({
    contributors: [a, c, d],
    fieldContributors: {
      id: [a],
      name: [a],
      coordinates: [a],
      "evses.0.status": [c],
      "evses.0.connectors.0": [c],
      "evses.0.connectors.1": [d],
    },
  });
  const { connectors } = nth(site.evses, 0);
  connectors.push({ ...nth(connectors, 0), key: "e1/2", maxPowerKw: 10 });
  const ctx = fakeCtx({ getIntegrationsByDomain: chargingDomain(sitesProvider([site])) });
  const result = await runEvPlan(
    ctx as unknown as HostIntegrationContext,
    () => [{ integrationId: "valhalla", provider: ctx._valhalla }],
    {
      waypoints: [
        [0, 50],
        [2.7, 50],
      ],
      vehicleId: "tesla:model_3:2024:model_3_long_range",
      socStartPct: 40,
      avoidClosures: false,
    },
  );
  expect(nth(result.stops, 0).fieldContributors?.powerKw).toEqual([c]);
  expect(nth(result.stops, 0).station.contributors).toEqual([a]);
  expect(nth(result.stops, 0).contributors).not.toContainEqual(d);
});

it("keeps planned model and total receipts from the base acquisition after rerouting", async () => {
  const base = { sourceId: "same", name: "Engine", attributionText: "Base model notice" };
  const final = { sourceId: "same", name: "Engine", attributionText: "Reroute notice" };
  const matrix = { sourceId: "matrix", name: "Matrix" };
  const ctx = fakeCtx({
    getIntegrationsByDomain: chargingDomain(
      sitesProvider([chargingSite({ tariffs: [energyTariff("price", 0.4)] })]),
    ),
  });
  const resultRoute = await ctx._valhalla.getRoute();
  ctx._valhalla.getRoute
    .mockReset()
    .mockResolvedValueOnce({
      ...resultRoute,
      routes: resultRoute.routes.map((r: Record<string, unknown>) => ({
        ...r,
        contributors: [base],
      })),
    })
    .mockResolvedValue({
      ...resultRoute,
      routes: resultRoute.routes.map((r: Record<string, unknown>) => ({
        ...r,
        contributors: [final],
      })),
    });
  ctx._valhalla.getMatrix.mockImplementation(async (s: unknown[], t: unknown[]) =>
    s.map(() => t.map(() => ({ seconds: 120, km: 2, contributors: [matrix] }))),
  );
  const result = await runEvPlan(
    ctx as unknown as HostIntegrationContext,
    () => [{ integrationId: "valhalla", provider: ctx._valhalla }],
    {
      waypoints: [
        [0, 50],
        [2.7, 50],
      ],
      vehicleId: "tesla:model_3:2024:model_3_long_range",
      socStartPct: 40,
      avoidClosures: false,
      homePricePerKwh: 0.3,
      homeCurrency: "EUR",
    },
  );
  expect(result.stops.length).toBeGreaterThan(0);
  expect(nth(result.routes, 0).contributors).toEqual([final]);
  expect(nth(result.stops, 0).fieldContributors?.arriveSocPct).toContainEqual(base);
  expect(nth(result.stops, 0).fieldContributors?.arriveSocPct).toContainEqual(matrix);
  expect(nth(result.stops, 0).fieldContributors?.arriveSocPct).not.toContainEqual(final);
  expect(result.totals.fieldContributors?.energyKwh).toEqual([base]);
  expect(result.totals.fieldContributors?.driveSeconds).toEqual([final]);
  expect(result.totals.fieldContributors?.estimatedCost).toContainEqual(base);
  expect(result.totals.fieldContributors?.estimatedCost).not.toContainEqual(final);
});

it.each([false, true])(
  "credits exactly the winning fresh availability status (own=%s)",
  async (own) => {
    const status = { sourceId: "live", name: "Winner status" };
    const unused = { sourceId: "unused-status", name: "Unused status" };
    const site = chargingSite({
      contributors: [],
      fieldContributors: {
        "evses.0.status": own ? [status] : [unused],
        "evses.0.connectors.0.status": own ? [unused] : [status],
        "evses.0.connectors.1.status": [unused],
        "evses.0.connectors.0.stale": [],
        "evses.0.connectors.0.statusAt": [],
        "evses.0.connectors": [unused],
      },
    });
    const evse = nth(site.evses, 0);
    if (!own) evse.status = undefined;
    nth(evse.connectors, 0).status = "available";
    evse.connectors.push({
      ...nth(evse.connectors, 0),
      key: "e1/2",
      status: "available",
      stale: true,
    });
    const ctx = fakeCtx({ getIntegrationsByDomain: chargingDomain(sitesProvider([site])) });
    const result = await runEvPlan(
      ctx as unknown as HostIntegrationContext,
      () => [{ integrationId: "valhalla", provider: ctx._valhalla }],
      {
        waypoints: [
          [0, 50],
          [2.7, 50],
        ],
        vehicleId: "tesla:model_3:2024:model_3_long_range",
        socStartPct: 40,
        avoidClosures: false,
      },
    );
    expect(nth(result.stops, 0).availability?.available).toBe(1);
    expect(nth(result.stops, 0).fieldContributors?.availability).toEqual([status]);
  },
);

it("keeps only selected approach matrix receipts in modeled values and exact energy inputs in totals", async () => {
  const used = { sourceId: "matrix", name: "Approach", attributionText: "Selected cell" };
  const unused = { sourceId: "other-matrix", name: "Unconsumed matrix cell" };
  const geometry = { sourceId: "geometry", name: "Model geometry" };
  const distance = { sourceId: "distance", name: "Unused scalar distance" };
  const ctx = fakeCtx();
  const routeResult = await ctx._valhalla.getRoute();
  ctx._valhalla.getRoute.mockResolvedValue({
    ...routeResult,
    routes: routeResult.routes.map((r: Record<string, unknown>) => ({
      ...r,
      fieldContributors: { geometry: [geometry], distance: [distance] },
      contributors: [geometry, distance],
    })),
  });
  ctx._valhalla.getMatrix.mockImplementation(async (s: unknown[], t: unknown[]) =>
    s.map((_, i) =>
      t.map((_, j) => ({
        seconds: 120,
        km: 2,
        contributors: i === 0 && j === 0 ? [used] : [unused],
      })),
    ),
  );
  const result = await runEvPlan(
    ctx as unknown as HostIntegrationContext,
    () => [{ integrationId: "valhalla", provider: ctx._valhalla }],
    {
      waypoints: [
        [0, 50],
        [2.7, 50],
      ],
      vehicleId: "tesla:model_3:2024:model_3_long_range",
      socStartPct: 40,
      avoidClosures: false,
    },
  );
  expect(nth(result.stops, 0).fieldContributors?.arriveSocPct).toContainEqual(used);
  expect(nth(result.stops, 0).fieldContributors?.arriveSocPct).not.toContainEqual(unused);
  expect(nth(result.stops, 0).fieldContributors?.arriveSocPct).not.toContainEqual(distance);
  expect(result.totals.fieldContributors.energyKwh).toEqual([geometry]);
});
