import type { BBox, EvVehicleSpec } from "@openmapx/core";
import {
  type ChargingSiteProvider,
  type ChargingSiteQuery,
  createSiteOrchestrator,
  type HostIntegrationContext,
} from "@openmapx/integration-framework";
import { nth } from "@openmapx/integration-framework/testing";
import type { ChargingSite, EnergyTariff, EvseStatus } from "@openmapx/mobility-core/ev-charging";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { stubClosureExclusions } from "./__tests__/support/closure-exclusion-stub.js";
import { type EvPlanArgs, type ResolvedRoutingProvider, runEvPlan } from "./ev-plan.js";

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

const compactCar: EvVehicleSpec = {
  batteryKwh: 60,
  baseWhPerKm: 200,
  massTonnes: 2,
  maxDcKw: 150,
  maxAcKw: 11,
  vehicleTaperSocPct: 80,
  connectors: ["ccs2"],
};

const chargingDomain = (provider: ReturnType<typeof sitesProvider>) => (d: string) =>
  d === "charging-sites"
    ? [{ id: "openconditions", providers: new Map([["charging-sites", [provider]]]) }]
    : [];

const straightLegs = (waypoints: [number, number][]) =>
  waypoints.slice(1).map((to, i) => ({
    distance: Math.abs(to[0] - nth(waypoints, i)[0]) * 71_500,
    duration: 6000,
    geometry: [nth(waypoints, i), to],
    steps: [],
  }));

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
    getRoute: vi.fn().mockImplementation(async (waypoints: [number, number][] = []) => ({
      routes: [{ ...baseRoute, legs: straightLegs(waypoints) }],
      activeRouteIndex: 0,
      waypoints: [],
    })),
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
    vi.useRealTimers();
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

  function noRouteViaChargers() {
    const ctx = fakeCtx();
    const answerBaseRoute = ctx._valhalla.getRoute.getMockImplementation();
    assert.isDefined(answerBaseRoute, "the fake Valhalla has no base route answer");
    ctx._valhalla.getRoute.mockImplementation(async (waypoints: unknown[]) =>
      waypoints.length > 2
        ? { routes: [], activeRouteIndex: 0, waypoints: [] }
        : answerBaseRoute(waypoints),
    );
    return ctx;
  }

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

  it("does not ask an engine again whose road distances failed", async () => {
    // Two stops, each found with two matrices.
    const sites = [0.7, 2].map((lng) => chargingSite({ id: `at-${lng}`, coordinates: [lng, 50] }));
    const ctx = fakeCtx({ getIntegrationsByDomain: chargingDomain(sitesProvider(sites)) });
    ctx._valhalla.getMatrix = vi.fn().mockRejectedValue(new Error("boom"));
    const result = await runEvPlan(
      ctx as unknown as HostIntegrationContext,
      () => [{ integrationId: "valhalla", provider: ctx._valhalla }],
      {
        waypoints: [
          [0, 50],
          [2.7, 50],
        ],
        vehicle: { ...compactCar, batteryKwh: 30 },
        socStartPct: 60,
      },
    );
    expect(result.stops).toHaveLength(2);
    expect(ctx._valhalla.getMatrix).toHaveBeenCalledTimes(2);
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

  it("marks a stop costed on a member or roaming tariff, or one with a congestion fee", async () => {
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
    expect(untyped.stops[0]).not.toHaveProperty("mayAddCongestionFee");
    const energyOnly = energyTariff("c", 0.59);
    const fee = { components: [{ type: "congestion_time" as const, price: 30 }] };
    const congested = await plan({ ...energyOnly, elements: [fee, ...energyOnly.elements] });
    const { mayAddCongestionFee, fieldContributors } = nth(congested.stops, 0);
    expect(mayAddCongestionFee).toBe(true);
    expect(fieldContributors?.mayAddCongestionFee).toBeDefined();
    expect(fieldContributors?.mayAddCongestionFee).toEqual(fieldContributors?.estimatedCost);
    expect(nth(congested.stops, 0).estimatedCost).toEqual(nth(untyped.stops, 0).estimatedCost);
  });

  it("marks a stop that only customers may use", async () => {
    const plan = async (over: Partial<ChargingSite>) => {
      const ctx = fakeCtx({
        getIntegrationsByDomain: chargingDomain(sitesProvider([chargingSite(over)])),
      });
      return runEvPlan(
        ctx as unknown as HostIntegrationContext,
        () => [{ integrationId: "valhalla", provider: ctx._valhalla }],
        {
          waypoints: [
            [0, 50],
            [2.7, 50],
          ],
          vehicleId: "tesla:model_3:2024:model_3_long_range",
          socStartPct: 40,
        },
      );
    };
    const parkingFor = (code: string) => ({
      audience: "public" as const,
      evses: chargingSite().evses.map((evse) => ({ ...evse, parkingRestrictions: [code] })),
    });
    expect(nth((await plan({ audience: "customers" })).stops, 0).customersOnly).toBe(true);
    expect(nth((await plan(parkingFor("customers"))).stops, 0).customersOnly).toBe(true);
    expect(nth((await plan(parkingFor("ev_only"))).stops, 0)).not.toHaveProperty("customersOnly");
  });

  it("counts and credits only the stalls the car could use like the planned one", async () => {
    const [visitors] = chargingSite().evses;
    assert.isDefined(visitors);
    const type2 = {
      ...nth(visitors.connectors, 0),
      standard: "IEC_62196_T2",
      current: "ac" as const,
    };
    const dual = (ccs: EvseStatus, other: EvseStatus) => [
      { ...type2, key: "type2", status: other },
      { ...nth(visitors.connectors, 0), status: ccs },
    ];
    const stalls = [
      { ...visitors, status: "occupied" as const },
      { ...visitors, key: "e2", parkingRestrictions: ["employees"] },
      { ...visitors, key: "e3", parkingRestrictions: ["customers"] },
      { ...visitors, key: "e4", connectors: [type2] },
      { ...visitors, key: "e5", lifecycle: "planned" },
      // Without a status of its own, only that of the plug the car uses counts.
      { ...visitors, key: "e6", status: undefined, connectors: dual("unknown", "available") },
      { ...visitors, key: "e7", status: undefined, connectors: dual("available", "occupied") },
    ];
    const credit = (sourceId: string) => [{ sourceId, name: sourceId }];
    const site = chargingSite({
      evses: stalls,
      fieldContributors: {
        "evses.0": credit("visitors"),
        "evses.1": credit("staff"),
        "evses.2": credit("customers"),
        "evses.3": credit("type 2"),
        "evses.4": credit("planned"),
        "evses.5": credit("free for others"),
        "evses.6.quantity": credit("dual"),
        "evses.6.connectors.0": credit("dual type 2"),
        "evses.6.connectors.1": credit("dual ccs"),
      },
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
        vehicle: compactCar,
        socStartPct: 50,
      },
    );
    const stop = nth(result.stops, 0);
    expect(stop.availability).toMatchObject({ available: 1, total: 2 });
    expect(stop.fieldContributors.availability?.map((c) => c.sourceId)).toEqual([
      "visitors",
      "dual ccs",
      "dual",
    ]);
  });

  it("reads a charger's opening hours on its own clock at the time of arrival", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // Monday noon in France; the charger is more than an hour away.
    vi.setSystemTime(new Date("2026-10-05T10:00:00Z"));
    const plan = async (openingHours: string, timeZone?: string) => {
      const site = chargingSite({ openingHours, timeZone });
      const ctx = fakeCtx({ getIntegrationsByDomain: chargingDomain(sitesProvider([site])) });
      return runEvPlan(
        ctx as unknown as HostIntegrationContext,
        () => [{ integrationId: "valhalla", provider: ctx._valhalla }],
        {
          waypoints: [
            [0, 50],
            [2.7, 50],
          ],
          vehicleId: "tesla:model_3:2024:model_3_long_range",
          socStartPct: 40,
        },
      );
    };
    expect((await plan("Mo-Fr 13:00-20:00")).stops).toHaveLength(1);
    expect((await plan("Mo-Fr 08:00-12:30")).stops).toHaveLength(0);
    expect((await plan("Tu-Su 00:00-24:00")).stops).toHaveLength(0);
    expect((await plan("Mo-Fr 13:00-20:00", "America/New_York")).stops).toHaveLength(0);
    // Hours that cannot be read rule nothing out.
    expect((await plan("ask at the desk")).stops).toHaveLength(1);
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
        socStartPct: 70,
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
    const tight = (r: typeof cautious) => r.warnings.filter((w) => w.kind === "tight-margin");
    expect(tight(cautious)).toHaveLength(tight(relaxed).length);
    // Not even a full battery keeps this one.
    expect((await plan(95)).warnings).toEqual([{ kind: "below-reserve" }]);
  });

  describe("on the final route", () => {
    const charger: [number, number] = [1.35, 50];
    const plan = async (ctx: ReturnType<typeof fakeCtx>, args: Partial<EvPlanArgs> = {}) => {
      const result = await runEvPlan(
        ctx as unknown as HostIntegrationContext,
        () => [{ integrationId: "valhalla", provider: ctx._valhalla }],
        {
          waypoints: [
            [0, 50],
            [2.7, 50],
          ],
          vehicle: compactCar,
          socStartPct: 50,
          ...args,
        },
      );
      return { ...result, arrival: result.totals.arrivalSocPct };
    };
    /** The way through the halfway charger, driving on for some km before and after charging. */
    const runVia = async (
      extraKm: [number, number],
      {
        legCount = 2,
        legHours = [1, 1],
        site = {} as Partial<ChargingSite>,
        args = {} as Partial<EvPlanArgs>,
      } = {},
    ) => {
      const priced = chargingSite({ tariffs: [energyTariff("t", 0.5)], ...site });
      const ctx = fakeCtx({ getIntegrationsByDomain: chargingDomain(sitesProvider([priced])) });
      const answerBaseRoute = ctx._valhalla.getRoute.getMockImplementation();
      assert.isDefined(answerBaseRoute, "the fake Valhalla has no route answer");
      const legs = extraKm.map((km, i) => ({
        distance: (96.5 + km) * 1000,
        duration: nth(legHours, i) * 3600,
        geometry: [
          i ? charger : [0, 50],
          charger,
          [1.35, 50 + km / 2 / 111.195],
          charger,
          i ? [2.7, 50] : charger,
        ],
      }));
      ctx._valhalla.getRoute.mockImplementation(async (waypoints: [number, number][]) => {
        const answer = await answerBaseRoute(waypoints);
        if (waypoints.length === 2) return answer;
        const geometry = legs.flatMap((leg) => leg.geometry);
        const route = { ...answer.routes[0], geometry, legs: legs.slice(0, legCount) };
        return { ...answer, routes: [route] };
      });
      return plan(ctx, args);
    };
    const planVia = async (...via: Parameters<typeof runVia>) => {
      const { stops, ...result } = await runVia(...via);
      expect(stops).toHaveLength(1);
      return { stop: nth(stops, 0), ...result };
    };

    it("works the session out again from the legs", async () => {
      const planned = await planVia([0, 0]);
      expect(planned.stop).toMatchObject({ arriveSocPct: 15, departSocPct: 80, addedKwh: 39.2 });
      expect(planned).toMatchObject({ arrival: 45, warnings: [] });

      const { stop, totals, warnings, arrival } = await planVia([20, 140]);
      // The last leg takes 52 kWh and the reserve is 6 of 60 kWh.
      expect(stop).toMatchObject({ arriveSocPct: 7, departSocPct: 97, addedKwh: 53.7 });
      expect(stop.chargeSeconds).toBeGreaterThan(planned.stop.chargeSeconds);
      expect(totals.chargeSeconds).toBe(stop.chargeSeconds);
      expect(stop.estimatedCost?.amount).toBeCloseTo(53.7 * 0.5, 1);
      expect(totals.energyKwh).toBeCloseTo((193 + 160) * 0.22, 0);
      expect(arrival).toBe(10);
      expect(warnings).toEqual([{ kind: "tight-margin", legIndex: 1 }]);
    });

    it("counts only the climbs of the last leg for the charge on arrival", async () => {
      const arrival = async (elevation: number[]) => {
        const ctx = fakeCtx();
        const flat = ctx._valhalla.getRoute.getMockImplementation();
        assert.isDefined(flat, "the fake Valhalla has no route answer");
        ctx._valhalla.getRoute.mockImplementation(async (waypoints: [number, number][]) => {
          const result = await flat(waypoints);
          const [route] = result.routes;
          return { ...result, routes: [{ ...route, elevation, elevationInterval: 1000 }] };
        });
        return (await plan(ctx)).arrival;
      };
      const flat = Array.from({ length: 194 }, () => 0);
      const climbAtTheStart = flat.map((_, km) => Math.min(km, 20) * 50);
      expect(await arrival(climbAtTheStart)).toBe(await arrival(flat));
      expect(await arrival(climbAtTheStart.toReversed().map((m) => -m))).toBeLessThan(
        (await arrival(flat)) ?? 0,
      );
    });

    it("ends the plan at a leg that takes more than the car has", async () => {
      for (const [extraKm, afterStopIndex] of [
        [[50, 0], -1],
        [[0, 190], 0],
      ] as const) {
        const { arrival, warnings } = await planVia([...extraKm]);
        expect(arrival).toBeUndefined();
        expect(warnings).toEqual([{ kind: "unreachable", afterStopIndex }]);
      }
    });

    it("names the leg that ends with little left", async () => {
      expect((await planVia([30, 0])).warnings).toEqual([{ kind: "tight-margin", legIndex: 0 }]);
      expect((await planVia([0, 90])).warnings).toEqual([{ kind: "tight-margin", legIndex: 1 }]);
    });

    it("says when the reserve cannot be kept", async () => {
      const { stop, arrival, warnings } = await planVia([0, 0], { args: { socArrivalMinPct: 70 } });
      expect(stop.departSocPct).toBe(100);
      expect(arrival).toBe(65);
      expect(warnings).toEqual([{ kind: "below-reserve" }]);
    });

    it("fails when the engine cannot route through an essential charger", async () => {
      // The direct route takes 42.5 kWh. At 50% the car has only 30 kWh.
      const ctx = noRouteViaChargers();
      await expect(plan(ctx, { socStartPct: 50 })).rejects.toThrow(
        "Routing via the charging stops returned no route",
      );
      expect(ctx._valhalla.getRoute).toHaveBeenCalledTimes(2);
    });

    it("uses the direct route when the engine finds no route through an optional charger", async () => {
      // At 75% the same car has 45 kWh, enough to finish below the requested reserve.
      const ctx = noRouteViaChargers();
      const { stops, totals, warnings, routes } = await plan(ctx, { socStartPct: 75 });
      expect(ctx._valhalla.getRoute).toHaveBeenCalledTimes(2);
      expect(stops).toEqual([]);
      expect(warnings).toEqual([{ kind: "below-reserve" }]);
      expect(totals).toMatchObject({ chargeSeconds: 0, driveSeconds: 12_000, arrivalSocPct: 4 });
      expect(nth(routes, 0).geometry).toHaveLength(7);
    });

    it("goes without a stop for the reserve that takes more than the car has", async () => {
      // The trip takes 42.5 kWh, and the way to the charger 45 kWh or more.
      const args = { socStartPct: 75 };
      expect((await planVia([0, 0], { args })).warnings).toEqual([]);
      const { stops, totals, warnings, routes } = await runVia([110, 0], { args });
      expect(stops).toEqual([]);
      expect(warnings).toEqual([{ kind: "below-reserve" }]);
      expect(totals).toMatchObject({
        chargeSeconds: 0,
        driveSeconds: 12_000,
        energyKwh: 42.5,
        arrivalSocPct: 4,
      });
      expect(nth(routes, 0).geometry).toHaveLength(7);
    });

    it.each([0, 1])("checks the trip as a whole when it names %i of its legs", async (legCount) => {
      const check = async (extraKm: number) => {
        const { stop, totals, warnings, arrival } = await planVia([extraKm, 0], { legCount });
        expect(stop).toMatchObject({ arriveSocPct: 15, departSocPct: 80, addedKwh: 39.2 });
        expect(totals.energyKwh).toBeCloseTo((193 + extraKm) * 0.22, 0);
        expect(arrival).toBeUndefined();
        return warnings;
      };
      expect(await check(50)).toEqual([]);
      expect(await check(90)).toEqual([{ kind: "tight-margin", legIndex: 1 }]);
      expect(await check(110)).toEqual([{ kind: "below-reserve" }]);
      expect(await check(130)).toEqual([{ kind: "unreachable", afterStopIndex: 0 }]);
    });

    it("warns of little charge at the destination also without a stop", async () => {
      const direct = async (socStartPct: number) => {
        const { stops, warnings } = await plan(fakeCtx(), { socStartPct });
        expect(stops).toHaveLength(0);
        return warnings;
      };
      // The trip takes 71 % of the battery and the reserve is 10 %.
      expect(await direct(84)).toEqual([{ kind: "tight-margin", legIndex: 0 }]);
      expect(await direct(88)).toEqual([]);
    });

    it.each([undefined, 0])("leaves what the start had without a stop at %s °C", async (tempC) => {
      const result = await plan(fakeCtx(), { socStartPct: 100, ambientTempC: tempC });
      expect(result.stops).toHaveLength(0);
      expect(result.totals.ambientTempC).toBe(tempC ?? 20);
      expect(result.arrival).toBe(
        Math.round(100 - (result.totals.energyKwh / compactCar.batteryKwh) * 100),
      );
    });

    it("shows no arrival charge or trip cost when the plan ends before the destination", async () => {
      const result = await plan(fakeCtx({ getIntegrationsByDomain: () => [] }), {
        homePricePerKwh: 0.3,
        homeCurrency: "EUR",
      });
      expect(result.warnings).toContainEqual({ kind: "unreachable", afterStopIndex: -1 });
      expect(result.totals).not.toHaveProperty("arrivalSocPct");
      expect(result.totals).not.toHaveProperty("estimatedCost");
    });

    it("does not price missing energy at home when the allowed networks cannot cover the trip", async () => {
      const result = await plan(fakeCtx(), {
        preferredNetworks: ["Elsewhere"],
        exclusiveNetworks: true,
        homePricePerKwh: 0.3,
        homeCurrency: "EUR",
      });
      expect(result.warnings).toContainEqual({ kind: "no-allowed-network", afterStopIndex: -1 });
      expect(result.totals).not.toHaveProperty("estimatedCost");
    });

    it("still prices a reachable drive below the requested reserve", async () => {
      const result = await plan(fakeCtx({ getIntegrationsByDomain: () => [] }), {
        socStartPct: 75,
        homePricePerKwh: 0.3,
        homeCurrency: "EUR",
      });
      expect(result.warnings).toContainEqual({ kind: "below-reserve" });
      expect(result.totals.estimatedCost).toMatchObject({ currency: "EUR", publicKwh: 0 });
    });

    it("marks a stop that may be closed by the time the car charges there", async () => {
      const site = { openingHours: "Mo-Su 08:00-14:00", timeZone: "Europe/Paris" };
      // The trip starts at 10:00 on the charger's clock.
      const leaving = (legHours: number) =>
        planVia([0, 0], {
          legHours: [legHours, 1],
          site,
          args: { departAt: "2026-10-05T09:00" },
        });
      expect((await leaving(2)).stop).not.toHaveProperty("mayBeClosed");
      // Open on arrival at 13:50, closed before the session ends.
      expect((await leaving(3 + 5 / 6)).stop.mayBeClosed).toBe(true);
      expect((await leaving(5)).stop.mayBeClosed).toBe(true);
    });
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

  it.each([1, -1])("can reach the charger across the date line (side %i)", async (side) => {
    // The road turns south just before the date line. The charger is a short
    // detour from that turn, on the other side.
    const start: [number, number] = [side * 179.4, 50];
    const turn: [number, number] = [side * 179.98, 50];
    const end: [number, number] = [turn[0], 49];
    const charger = chargingSite({ coordinates: [-side * 179.99, 50] });
    const provider = sitesProvider();
    provider.searchSites.mockImplementation(async ([west, , east]: BBox) => {
      if (west < -180 || east > 180 || west > east) throw new Error("invalid bbox");
      if (west <= charger.coordinates[0] && east >= charger.coordinates[0])
        return { sites: [charger] };
      return side === 1 ? { sites: [] } : { sites: [], partial: "unavailable" };
    });
    const ctx = fakeCtx({ getIntegrationsByDomain: chargingDomain(provider) });
    ctx._valhalla.getRoute.mockImplementation(async (points: [number, number][]) => {
      const via = points.length === 3 ? charger.coordinates : turn;
      const legs = [
        { geometry: [start, via], distance: 42_000, duration: 1800, steps: [] },
        { geometry: [via, end], distance: 111_000, duration: 4000, steps: [] },
      ];
      const route = {
        geometry: [start, via, end],
        distance: 153_000,
        duration: 5800,
        legs,
        steps: [],
        mode: "driving",
      };
      return { routes: [route], activeRouteIndex: 0, waypoints: [] };
    });
    const result = await runEvPlan(
      ctx as unknown as HostIntegrationContext,
      () => [{ integrationId: "valhalla", provider: ctx._valhalla }],
      { waypoints: [start, end], vehicle: compactCar, socStartPct: 30, avoidClosures: false },
    );
    expect(result.stops).toHaveLength(1);
    expect(result.warnings.some((w) => w.kind === "partial-charger-data")).toBe(side === -1);
    expect(provider.searchSites).toHaveBeenCalledTimes(2);
    expect(provider.searchSites.mock.calls.map(([, query]) => query.maxSites)).toEqual([
      4000, 4000,
    ]);
    // Approach distances start just before the turn, not back at the trip origin.
    const [sources] = nth(ctx._valhalla.getMatrix.mock.calls, 0);
    expect(side * sources[0][0]).toBeGreaterThan(179.85);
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
      socStartPct: 20,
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
      socStartPct: 20,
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

  it.each([
    ["JPY", "JPY", 500.6, 501],
    ["JPY", "EUR", 500.6, 501],
    ["KWD", "KWD", 1.234, 1.234],
    ["KWD", "EUR", 1.234, 1.234],
  ] as const)(
    "uses the same precision for a %s stop and the trip total in %s",
    async (currency, homeCurrency, price, amount) => {
      const tariff: EnergyTariff = {
        ...energyTariff("flat", 0, currency),
        elements: [{ components: [{ type: "flat", price }] }],
      };
      const ctx = fakeCtx({
        getIntegrationsByDomain: chargingDomain(
          sitesProvider([chargingSite({ tariffs: [tariff] })]),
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
          homePricePerKwh: 0,
          homeCurrency,
        },
      );
      expect(result.stops).toHaveLength(1);
      expect(nth(result.stops, 0).estimatedCost).toEqual({ currency, amount });
      const total = result.totals.estimatedCost;
      expect(currency === homeCurrency ? total : total?.otherCurrencies?.[0]).toMatchObject({
        currency,
        amount,
      });
    },
  );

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

it.each([
  [2, "final"],
  [0, "base"],
])("credits a stop on a final route with %i legs to the %s route", async (legCount, source) => {
  const base = { sourceId: "same", name: "Engine", attributionText: "Base model notice" };
  const final = { sourceId: "same", name: "Engine", attributionText: "Reroute notice" };
  const matrix = { sourceId: "matrix", name: "Matrix" };
  const byLeg = { sourceId: "legs", name: "Legs" };
  const ctx = fakeCtx({
    getIntegrationsByDomain: chargingDomain(
      sitesProvider([chargingSite({ tariffs: [energyTariff("price", 0.4)] })]),
    ),
  });
  const resultRoute = await ctx._valhalla.getRoute();
  const legs = straightLegs([
    [0, 50],
    [1.35, 50],
    [2.7, 50],
  ]);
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
        legs: legs.slice(0, legCount).map((leg) => ({ ...leg, contributors: [byLeg] })),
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
  const model = source === "base" ? [base, matrix] : [final, byLeg];
  const credits = nth(result.stops, 0).fieldContributors?.arriveSocPct;
  expect(credits).toEqual(expect.arrayContaining(model));
  for (const other of [base, matrix, final, byLeg])
    if (!model.includes(other)) expect(credits).not.toContainEqual(other);
  expect(result.totals.fieldContributors?.energyKwh).toEqual([final]);
  expect(result.totals.fieldContributors?.driveSeconds).toEqual([final]);
  expect(result.totals.fieldContributors?.estimatedCost).toContainEqual(final);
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

it("caches currency minor-unit lookups across plans and falls back to 2 decimals for unknown currencies", async () => {
  const Original = Intl.NumberFormat;
  let constructed = 0;
  Intl.NumberFormat = new Proxy(Original, {
    construct(target, args, newTarget) {
      constructed += 1;
      return Reflect.construct(target, args, newTarget);
    },
  });
  try {
    const runFor = async (currency: string) => {
      const site = chargingSite({
        tariffs: [energyTariff("t1", 0.4375, currency)],
        evses: [
          {
            ...nth(chargingSite().evses, 0),
            connectors: [
              {
                ...nth(nth(chargingSite().evses, 0).connectors, 0),
                tariffIds: ["t1"],
              },
            ],
          },
        ],
      });
      const ctx = fakeCtx({ getIntegrationsByDomain: chargingDomain(sitesProvider([site])) });
      return runEvPlan(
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
    };

    const firstJpy = await runFor("JPY");
    const secondJpy = await runFor("JPY");
    expect(Number.isInteger(nth(firstJpy.stops, 0).estimatedCost?.amount)).toBe(true);
    expect(secondJpy.stops[0]?.estimatedCost).toEqual(firstJpy.stops[0]?.estimatedCost);
    expect(constructed).toBe(1);

    const unknown = await runFor("INVALID_CUR");
    const unknown2 = await runFor("INVALID_CUR");
    expect(unknown.stops[0]?.estimatedCost?.currency).toBe("INVALID_CUR");
    expect(unknown2.stops[0]?.estimatedCost).toEqual(unknown.stops[0]?.estimatedCost);
    // Unknown currency codes are never cached.
    expect(constructed).toBe(3);
  } finally {
    Intl.NumberFormat = Original;
  }
});
