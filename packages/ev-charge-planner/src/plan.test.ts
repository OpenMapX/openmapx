import type { BoundingBox, EvVehicleSpec, LngLat } from "@openmapx/core";
import type {
  ChargingConnector,
  ChargingSite,
  EnergyTariff,
  EnergyTariffRestrictions,
  Evse,
  EvseStatus,
} from "@openmapx/mobility-core/ev-charging";
import { describe, expect, it, vi } from "vitest";
import { estimateSessionCost, pickEvses, planCharges, planOnRoute, tariffMatches } from "./plan.js";
import { ChargerSourcesUnavailableError, type PlanCallbacks } from "./types.js";

const vehicle: EvVehicleSpec = {
  batteryKwh: 60,
  baseWhPerKm: 200,
  massTonnes: 2,
  maxDcKw: 150,
  maxAcKw: 11,
  vehicleTaperSocPct: 80,
  connectors: ["ccs2"],
};
/** Monday 2026-10-05, 10:00 in Paris (the test route runs through northern France). */
const NOW = Date.parse("2026-10-05T10:00:00+02:00");

// straight flat east-west route: 7 pts at lat 50 spanning 2.7° lon ≈ 193 km
// (NOT 300 km: cos(50°) shrinks longitude; energy uses the haversine geometry).
function longRoute() {
  const pts: [number, number][] = Array.from({ length: 7 }, (_, i) => [i * 0.45, 50]);
  return {
    distance: 193_000,
    duration: 12_000,
    geometry: pts,
    legs: [],
    steps: [],
    mode: "driving" as const,
  };
}

const connector = (key: string, over: Partial<ChargingConnector> = {}): ChargingConnector => ({
  key,
  standard: "IEC_62196_T2_COMBO",
  current: "dc",
  maxPowerKw: 150,
  tariffIds: [],
  stale: false,
  ...over,
});

const evse = (key: string, over: Partial<Evse> = {}): Evse => ({
  key,
  quantity: 1,
  stale: false,
  capabilities: [],
  parkingRestrictions: [],
  connectors: [connector(`${key}/1`)],
  ...over,
});

const site = (id: string, lng: number, over: Partial<ChargingSite> = {}): ChargingSite => ({
  id,
  name: id,
  coordinates: [lng, 50],
  payment: [],
  authentication: [],
  closed: false,
  planned: false,
  evses: [evse(`${id}-1`)],
  tariffs: [],
  sources: ["ocm-charging"],
  attributions: [],
  ...over,
});

/** A site whose charge points report these statuses, each observed a minute before NOW. */
const withStatuses = (id: string, lng: number, statuses: EvseStatus[], stale = false) =>
  site(id, lng, {
    evses: statuses.map((status, i) =>
      evse(`${id}-${i}`, { status, statusAt: new Date(NOW - 60_000).toISOString(), stale }),
    ),
  });

type Element = EnergyTariff["elements"][number];

const tariff = (id: string, elements: Element[], over: Partial<EnergyTariff> = {}) =>
  ({
    id,
    currency: "EUR",
    elements,
    priceIncludesVat: true,
    sourceId: "nl-ndw-charging",
    ...over,
  }) satisfies EnergyTariff;

const energy = (price: number, restrictions?: Element["restrictions"]): Element => ({
  components: [{ type: "energy", price }],
  ...(restrictions ? { restrictions } : {}),
});

const flatMatrix = (seconds = 120, km = 2) =>
  vi
    .fn()
    .mockImplementation(async (s: LngLat[], t: LngLat[]) =>
      s.map(() => t.map(() => ({ seconds, km }))),
    );

const baseInput = {
  route: longRoute(),
  vehicle,
  socArrivalMinKwh: 6,
  socTargetKwh: 48,
  ambientTempC: 20,
  nowMs: NOW,
  tripStartMs: NOW,
};

/** A costed tariff's main price: the amount and unit, formatted by the client in its locale. */
const eurPer = (amount: number, unit: "kWh" | "h" | "session") => ({
  amount,
  currency: "EUR",
  unit,
});

/** Kilometres east along the 50th parallel, as degrees of longitude. */
const KM_PER_DEG = 111.195 * Math.cos((50 * Math.PI) / 180);
const lngAt = (km: number) => km / KM_PER_DEG;
const atKm = (km: number, over: Partial<ChargingSite> = {}) => site(`km${km}`, lngAt(km), over);
const chargerAt = (km: number, maxPowerKw: number) =>
  atKm(km, {
    evses: [evse(`e${km}`, { connectors: [connector(`e${km}/1`, { maxPowerKw })] })],
  });

/** A straight trip of `km` kilometres at 100 km/h, for a 77 kWh car that uses 0.2035 kWh/km. */
const KWH_PER_KM = 0.185 * 1.1;
const trip = (km: number, startPct: number, stepKm = 1) => ({
  ...baseInput,
  route: {
    ...longRoute(),
    distance: km * 1000,
    duration: km * 36,
    geometry: Array.from({ length: km / stepKm + 1 }, (_, i): LngLat => [lngAt(i * stepKm), 50]),
  },
  vehicle: { ...vehicle, batteryKwh: 77, baseWhPerKm: 185 },
  socStartKwh: 77 * (startPct / 100),
  socArrivalMinKwh: 7.7,
  socTargetKwh: 77 * 0.8,
});

/**
 * Charger sources and an engine that know where things are. On this one-way
 * road, a place the car has passed takes 65 km to come back to.
 */
function onRoad(sites: ChargingSite[]) {
  const kmEast = (from: LngLat, to: LngLat) => (to[0] - from[0]) * KM_PER_DEG;
  const kmNorth = (from: LngLat, to: LngLat) => Math.abs(to[1] - from[1]) * 111.195;
  const searchedKm: number[] = [];
  return {
    searchedKm,
    requestCorridorChargers: async (boxes: readonly BoundingBox[]) =>
      boxes.flatMap(({ west, south, east, north }) => {
        searchedKm.push(Math.round(((west + east) / 2) * KM_PER_DEG));
        return sites.filter(
          ({ coordinates: [lng, lat] }) =>
            lng >= west && lng <= east && lat >= south && lat <= north,
        );
      }),
    requestMatrix: async (from: LngLat[], to: LngLat[]) =>
      from.map((a) =>
        to.map((b) => {
          const east = kmEast(a, b);
          const km = (east < -0.001 ? 65 : east) + kmNorth(a, b);
          return { km, seconds: km * 36 };
        }),
      ),
    isOpenThroughout: vi.fn(async (_: ChargingSite, _from: Date, _until: Date) => true),
  };
}

/** A route with legs that end at these kilometres, driven at 100 km/h. */
const withLegs = (route: ReturnType<typeof trip>["route"], endsKm: number[]) => ({
  ...route,
  legs: endsKm.map((km, i) => {
    const legKm = km - (endsKm[i - 1] ?? 0);
    return { distance: legKm * 1000, duration: legKm * 36, geometry: [], steps: [] };
  }),
});

/** The charge point a vehicle would use first at a site. */
const pickEvse = (at: ChargingSite, car: EvVehicleSpec) => pickEvses(at, car)[0] ?? null;

const monday = (time: string) => ({ date: "2026-10-05", time, day: "MO" as const });

describe("planCharges", () => {
  it("returns no stops when the trip is within range", async () => {
    const cb = { requestCorridorChargers: vi.fn().mockResolvedValue([]), requestMatrix: vi.fn() };
    // 60kWh battery, 200Wh/km => ~300km range; start full, reserve 0 -> reachable
    const plan = await planCharges({ ...baseInput, socStartKwh: 60, socArrivalMinKwh: 0 }, cb);
    expect(plan.stops).toHaveLength(0);
    expect(cb.requestCorridorChargers).not.toHaveBeenCalled();
  });

  it("inserts a compatible mid-route stop when range is insufficient", async () => {
    const cb = {
      requestCorridorChargers: vi.fn().mockResolvedValue([site("mid", 1.35)]),
      requestMatrix: flatMatrix(),
    };
    const plan = await planCharges({ ...baseInput, socStartKwh: 30 }, cb);
    expect(plan.stops.length).toBeGreaterThanOrEqual(1);
    expect(plan.stops[0]?.connector).toBe("ccs2");
    expect(plan.stops[0]?.evse.key).toBe("mid-1");
    expect(plan.totalChargeSeconds).toBeGreaterThan(0);
  });

  it.each([
    ["the vehicle", { vehicle: { ...vehicle, maxDcKw: 1e-300 } }, {}],
    ["the charger", {}, { maxPowerKw: 1e-300 }],
  ])("plans no stop where %s charges at next to no power", async (_, input, connectorPower) => {
    const slow = site("slow", 1.35, {
      evses: [evse("slow-1", { connectors: [connector("slow-1/1", connectorPower)] })],
      tariffs: [tariff("day-and-night", [energy(0.5, { startTime: "08:00", endTime: "20:00" })])],
    });
    const cb = {
      requestCorridorChargers: vi.fn().mockResolvedValue([slow]),
      requestMatrix: flatMatrix(),
    };
    const plan = await planCharges({ ...baseInput, ...input, socStartKwh: 30 }, cb);
    expect(plan.stops).toHaveLength(0);
    expect(plan.warnings).toContainEqual({ kind: "unreachable", afterStopIndex: -1 });
  });

  it("still plans a stop at a household socket", async () => {
    const socket = site("socket", 1.35, {
      evses: [evse("socket-1", { connectors: [connector("socket-1/1", { maxPowerKw: 1.4 })] })],
    });
    const cb = {
      requestCorridorChargers: vi.fn().mockResolvedValue([socket]),
      requestMatrix: flatMatrix(),
    };
    const plan = await planCharges({ ...baseInput, socStartKwh: 30 }, cb);
    expect(plan.stops[0]?.evse.key).toBe("socket-1");
  });

  it("requests no distances between chargers, and none to the least promising ones", async () => {
    // 3,000 sites, the later ones ever farther from the route.
    const sites = Array.from({ length: 3_000 }, (_, i) =>
      site(`s${i}`, 1.35, { coordinates: [1.35, 50 + i * 0.0001] }),
    );
    const cb = {
      requestCorridorChargers: vi.fn().mockResolvedValue(sites.toReversed()),
      requestMatrix: flatMatrix(),
    };
    const plan = await planCharges({ ...baseInput, socStartKwh: 30 }, cb);
    expect(plan.stops[0]?.coordinates[1]).toBeLessThan(50.01);
    for (const [sources, targets] of cb.requestMatrix.mock.calls)
      expect(sources.length * targets.length).toBeLessThanOrEqual(100);
    expect(cb.requestMatrix).toHaveBeenCalledTimes(2 * plan.stops.length);
  });

  it("warns unreachable when no compatible charger exists", async () => {
    const chademoOnly = site("chademo-only", 1.35, {
      evses: [
        evse("e1", {
          connectors: [connector("e1/1", { standard: "CHADEMO", maxPowerKw: 50 })],
        }),
      ],
    });
    const cb = {
      requestCorridorChargers: vi.fn().mockResolvedValue([chademoOnly]),
      requestMatrix: vi.fn().mockResolvedValue([[{ seconds: 120, km: 2 }]]),
    };
    const plan = await planCharges({ ...baseInput, socStartKwh: 20 }, cb);
    expect(plan.warnings.some((w) => w.kind === "unreachable")).toBe(true);
  });

  it("emits no-charger-data when the source returns nothing but a stop was needed", async () => {
    const cb = { requestCorridorChargers: vi.fn().mockResolvedValue([]), requestMatrix: vi.fn() };
    const plan = await planCharges({ ...baseInput, socStartKwh: 20 }, cb);
    expect(plan.warnings.some((w) => w.kind === "no-charger-data")).toBe(true);
  });

  it("says the charger sources did not answer when a window's search fails", async () => {
    const cb = {
      requestCorridorChargers: vi.fn().mockRejectedValue(new ChargerSourcesUnavailableError()),
      requestMatrix: vi.fn(),
    };
    const plan = await planCharges({ ...baseInput, socStartKwh: 20 }, cb);
    expect(plan.warnings).toEqual([
      { kind: "charger-sources-unavailable" },
      { kind: "unreachable", afterStopIndex: -1 },
    ]);
  });

  it("still drives below the reserve when the charger sources do not answer", async () => {
    const cb = { ...onRoad([]), requestCorridorChargers: vi.fn() };
    cb.requestCorridorChargers.mockRejectedValue(new ChargerSourcesUnavailableError());
    const { stops, warnings } = await planCharges(trip(295, 80), cb);
    expect(stops).toHaveLength(0);
    expect(warnings).toEqual([{ kind: "charger-sources-unavailable" }]);
    expect(cb.requestCorridorChargers).toHaveBeenCalledTimes(1);
  });

  it("needs a stop when the charge falls just short of the trip", async () => {
    const input = { ...trip(200, 80), socArrivalMinKwh: 0 };
    const plan = (shortKwh: number) => {
      const socStartKwh = 200 * KWH_PER_KM - shortKwh;
      return planCharges({ ...input, socStartKwh }, onRoad([]));
    };
    const { totalEnergyKwh } = await plan(0);
    const missingKwh = 200 * KWH_PER_KM - totalEnergyKwh;
    expect((await plan(missingKwh)).warnings).toEqual([]);
    expect((await plan(missingKwh + 0.02)).warnings).toContainEqual({
      kind: "unreachable",
      afterStopIndex: -1,
    });
  });

  it("lets any other failure of the charger search fail the plan", async () => {
    const cb = {
      requestCorridorChargers: vi.fn().mockRejectedValue(new TypeError("bug")),
      requestMatrix: vi.fn(),
    };
    await expect(planCharges({ ...baseInput, socStartKwh: 20 }, cb)).rejects.toThrow("bug");
  });

  it("looks earlier on the route when no charger is near the farthest point in reach", async () => {
    const cb = onRoad([100, 200, 300, 400].map((km) => atKm(km)));
    const plan = await planCharges(trip(500, 80), cb);
    expect(plan.stops.map((s) => s.site.id)).toEqual(["km200"]);
    expect(plan.warnings).toEqual([]);
    expect(cb.searchedKm).toEqual([246, 189]);
  });

  it("looks everywhere on the part of the route in reach", async () => {
    // The first search is around km 246, the next ones 57 km apart.
    for (const km of [274, 275.9, 276, 276.1, 218, 217, 216, 215.95, 215.9, 190, 160, 102]) {
      const plan = await planCharges(trip(500, 80), onRoad([atKm(km)]));
      expect(plan.stops.map((s) => s.site.id)).toEqual([`km${km}`]);
    }
  });

  it("gives up a stop that leads nowhere for one that does", async () => {
    // At 0.2035 kWh/km, even a full 77 kWh covers 368 km but not 385 km.
    const offer = (km: number, price: number) =>
      atKm(km, {
        evses: [evse(`e${km}`, { connectors: [connector(`e${km}/1`, { maxPowerKw: 100 })] })],
        tariffs: [tariff("t", [energy(price)])],
      });
    const chargers = [offer(230, 0.3), offer(247, 0.6), offer(615, 0.6)];
    const plan = await planCharges(trip(750, 80), onRoad(chargers));
    expect(plan.warnings).toEqual([]);
    expect(plan.stops.map((s) => s.site.id)).toEqual(["km247", "km615"]);
    expect(plan.stops[0]?.arriveSocKwh).toBeCloseTo(61.6 - 247 * KWH_PER_KM, 1);
    expect((await planCharges(trip(500, 80), onRoad(chargers))).stops[0]?.site.id).toBe("km230");
  });

  it.each([
    ["without a stop", 295, [], [{ kind: "no-charger-data" }]],
    ["after a stop", 590, [230], []],
  ])("arrives below the reserve %s rather than not at all", async (_, km, chargers, reason) => {
    const input = trip(km, 80);
    const cb = onRoad(chargers.map((at) => atKm(at)));
    const estimate = await planCharges(input, cb);
    const route = withLegs(input.route, [...chargers, km]);
    const plan = await planOnRoute(estimate, { ...input, route }, undefined);
    expect(plan.stops).toHaveLength(chargers.length);
    expect(plan.warnings).toEqual([...reason, { kind: "below-reserve" }]);
    expect(plan.arrivalSocKwh).toBeLessThan(input.socArrivalMinKwh);
  });

  it("charges to the full where that is the only way to the destination", async () => {
    // From km 150 the trip takes 55 of the 60 kWh, and the reserve is 6 kWh.
    const input = { ...trip(400, 0), vehicle, socStartKwh: 48, socArrivalMinKwh: 6 };
    const chargers = onRoad([atKm(150)]);
    const failsAfterTheStop = {
      ...chargers,
      requestCorridorChargers: async (boxes: readonly BoundingBox[]) => {
        if (chargers.searchedKm.length > 0) throw new ChargerSourcesUnavailableError();
        return chargers.requestCorridorChargers(boxes);
      },
    };
    for (const cb of [chargers, failsAfterTheStop]) {
      chargers.searchedKm.length = 0;
      const { stops, warnings } = await planCharges(input, cb);
      expect(stops.map((s) => [s.site.id, s.departSocKwh])).toEqual([["km150", 60]]);
      expect(warnings.map((w) => w.kind)).not.toContain("unreachable");
      expect(new Set(chargers.searchedKm).size).toBe(chargers.searchedKm.length);
    }
  });

  it("keeps the reserve with one more stop where there is one", async () => {
    const input = { ...trip(400, 0), vehicle, socStartKwh: 48, socArrivalMinKwh: 6 };
    const estimate = await planCharges(input, onRoad([150, 300].map((km) => atKm(km))));
    const route = withLegs(input.route, [150, 300, 400]);
    const { stops, warnings } = await planOnRoute(estimate, { ...input, route }, undefined);
    expect(warnings).toEqual([]);
    expect(stops.map((s) => [s.site.id, s.departSocKwh])).toEqual([
      ["km150", 48],
      ["km300", expect.any(Number)],
    ]);
  });

  it("goes to a charger by the road the car is on, not by the one it comes back on", async () => {
    // The route turns at km 275 and comes back 100 m north of the way there.
    const there = trip(275, 80).route.geometry;
    const back = there.slice(50).map(([lng, lat]): LngLat => [lng, lat + 0.1 / 111.195]);
    const input = trip(500, 80);
    input.route.geometry = [...there, ...back.reverse()];
    const coordinates: LngLat = [lngAt(245), 50 + 0.07 / 111.195];
    const plan = await planCharges(input, onRoad([atKm(245, { coordinates })]));
    expect(plan.warnings).toEqual([]);
    expect(plan.stops[0]?.arriveSocKwh).toBeCloseTo(61.6 - 245 * KWH_PER_KM, 0);
  });

  it.each([
    ["behind", 500, 90, 200],
    ["ahead of", 600, 80, 265],
  ])("goes by where a charger %s the searched point is", async (_, km, startPct, chargerKm) => {
    const input = trip(km, startPct);
    const plan = await planCharges(input, onRoad([atKm(chargerKm)]));
    expect(plan.warnings).toEqual([]);
    expect(plan.stops).toHaveLength(1);
    const [stop] = plan.stops;
    expect(stop?.arriveSocKwh).toBeCloseTo(input.socStartKwh - chargerKm * KWH_PER_KM, 1);
    expect(stop?.departSocKwh).toBeCloseTo((km - chargerKm) * KWH_PER_KM + 7.7, 1);
  });

  it("counts the detour to a charger both ways, at the outside temperature", async () => {
    const away: LngLat = [lngAt(150), 50 + 20 / 111.195];
    const input = { ...trip(300, 80), ambientTempC: -10 };
    const plan = await planCharges(input, onRoad([atKm(150, { coordinates: away })]));
    expect(plan.warnings).toEqual([]);
    const detourKwh = 20 * 0.185 * 1.15 * 1.36;
    const halfwayKwh = 150 * KWH_PER_KM * 1.36;
    expect(plan.stops).toHaveLength(1);
    expect(plan.stops[0]?.arriveSocKwh).toBeCloseTo(61.6 - halfwayKwh - detourKwh, 1);
    expect(plan.stops[0]?.departSocKwh).toBeCloseTo(
      Math.max(61.6, halfwayKwh + detourKwh + 7.7),
      1,
    );
  });

  it.each([60, 70, 80, 90, 100])(
    "finds the chargers of the only allowed network from %i %",
    async (startPct) => {
      const others = Array.from({ length: 24 }, (_, i) => (i + 1) * 20);
      const cb = onRoad([
        ...others.map((km) => atKm(km, { operator: { name: "EnBW" } })),
        ...[90, 210, 330, 450].map((km) => atKm(km, { operator: { name: "Ionity" } })),
      ]);
      const plan = await planCharges(
        { ...trip(500, startPct), exclusiveNetworkKeys: new Set(["ionity"]) },
        cb,
      );
      expect(plan.warnings).toEqual([]);
      expect(plan.stops.length).toBeGreaterThan(0);
      expect(plan.stops.every((s) => s.site.operator?.name === "Ionity")).toBe(true);
    },
  );

  it("blames the allowed networks when a searched window had only others", async () => {
    const cb = onRoad([atKm(240, { operator: { name: "EnBW" } })]);
    const plan = await planCharges(
      { ...trip(500, 80), exclusiveNetworkKeys: new Set(["ionity"]) },
      cb,
    );
    expect(cb.searchedKm.length).toBeGreaterThan(1);
    expect(plan.warnings).toEqual([{ kind: "no-allowed-network", afterStopIndex: -1 }]);
  });

  it.each([5, 14, 15])("charges near the start when it leaves with %i %", async (startPct) => {
    const cb = onRoad([atKm(1)]);
    const plan = await planCharges(trip(200, startPct), cb);
    expect(plan.stops.map((s) => s.site.id)).toEqual(["km1"]);
    expect(plan.warnings).toEqual([]);
    expect(cb.searchedKm).toHaveLength(1);
  });

  it.each([
    ["on the route", 0],
    ["off the route", 15],
  ])("charges only once at a charger %s when there is none after it", async (_, northKm) => {
    const coordinates: LngLat = [lngAt(230), 50 + northKm / 111.195];
    const neighbours = ["a", "b"].map((id) => site(id, 0, { coordinates }));
    const cb = onRoad(neighbours);
    const plan = await planCharges(trip(900, 80), cb);
    expect(plan.stops).toHaveLength(1);
    expect(plan.warnings).toEqual([{ kind: "unreachable", afterStopIndex: 0 }]);
    expect(cb.searchedKm.length).toBeLessThan(15);
  });

  it.each(["ordinary", "date line"])("limits provider requests for %s windows", async (kind) => {
    const cb = onRoad([]);
    const input = trip(9_000, 80, 10);
    if (kind === "date line")
      input.route.geometry = [
        [179.99, -40],
        [179.99, 40],
      ];
    const plan = await planCharges(
      {
        ...input,
        vehicle: { ...input.vehicle, batteryKwh: 1_500 },
        socStartKwh: 1_200,
        socTargetKwh: 1_200,
      },
      cb,
    );
    expect(cb.searchedKm).toHaveLength(24);
    expect(plan.stops).toHaveLength(0);
    expect(plan.warnings).toContainEqual({ kind: "unreachable", afterStopIndex: -1 });
  });

  const acrossGap = (km = 600) => ({
    ...trip(km, 0),
    vehicle,
    socStartKwh: 48,
    socTargetKwh: 48,
    socArrivalMinKwh: 6,
  });

  it("charges past the target to reach the next charger across a gap", async () => {
    // At 0.22 kWh/km the 240 km gap takes 52.8 kWh. At the usual 80% the car has 48.
    const input = acrossGap();
    const first = atKm(150, { tariffs: [tariff("t", [energy(0.5)])] });
    const second = atKm(390);
    const cb = onRoad([first, second]);
    const approach = { sourceId: "matrix", name: "Road to the second charger" };
    const estimate = await planCharges(input, {
      ...cb,
      async requestMatrix(from, to) {
        const cells = await cb.requestMatrix(from, to);
        return cells.map((row) =>
          row.map((cell, i) =>
            to[i]?.[0] === second.coordinates[0] ? { ...cell, contributors: [approach] } : cell,
          ),
        );
      },
    });
    expect(estimate.stops.map((s) => s.site.id)).toEqual(["km150", "km390"]);
    expect(estimate.warnings).toEqual([]);
    expect(estimate.stops[0]?.departSocKwh).toBeCloseTo(55.8, 1);
    expect(estimate.stops[1]?.arriveSocKwh).toBeCloseTo(3, 1);
    expect(estimate.stops[0]?.estimatedCost?.amount).toBeCloseTo((55.8 - 15) * 0.5, 1);
    expect(estimate.stops[0]?.matrixContributors).toEqual([approach]);
    const route = withLegs(input.route, [150, 390, 600]);
    const plan = await planOnRoute(estimate, { ...input, route }, undefined);
    expect(plan.arrivalSocKwh).toBeCloseTo(6, 1);
    expect(Math.abs(plan.totalChargeSeconds - estimate.totalChargeSeconds)).toBeLessThan(10);
    expect(cb.searchedKm.length).toBeLessThanOrEqual(24);
    expect(new Set(cb.searchedKm).size).toBe(cb.searchedKm.length);
  });

  it("can top up at the last charger before a gap even when arriving above the target", async () => {
    // At km 50 the car still has 66.8 kWh. Reaching km 400 needs 71.2 kWh.
    const input = trip(600, 100);
    const cb = onRoad([atKm(50), atKm(400)]);
    const estimate = await planCharges(input, cb);
    expect(estimate.stops.map((s) => s.site.id)).toEqual(["km50", "km400"]);
    expect(estimate.stops[0]?.arriveSocKwh).toBeGreaterThan(input.socTargetKwh);
    expect(estimate.stops[0]?.departSocKwh).toBeCloseTo(350 * KWH_PER_KM + 0.05 * 77, 1);
    expect(estimate.stops[1]?.arriveSocKwh).toBeCloseTo(0.05 * 77, 1);
    const route = withLegs(input.route, [50, 400, 600]);
    const plan = await planOnRoute(estimate, { ...input, route }, undefined);
    expect(plan.arrivalSocKwh).toBeGreaterThanOrEqual(input.socArrivalMinKwh);
    expect(cb.searchedKm.length).toBeLessThanOrEqual(24);
  });

  it("skips an early top-up when a normal stop works or the top-up cannot bridge the gap", async () => {
    const input = trip(600, 100);
    const find = async (secondKm: number) => {
      const { stops } = await planCharges(input, onRoad([atKm(50), atKm(secondKm)]));
      return stops.map((s) => s.site.id);
    };
    expect(await find(320)).toEqual(["km320"]);
    expect(await find(450)).toEqual([]);
  });

  it("keeps an open early charger when a later one is closed at arrival", async () => {
    const cb = onRoad([atKm(50), atKm(60, { openingHours: "off" }), atKm(400)]);
    cb.isOpenThroughout.mockImplementation(async (site) => site.openingHours !== "off");
    const estimate = await planCharges(trip(600, 100), cb);
    expect(estimate.stops.map((s) => s.site.id)).toEqual(["km50", "km400"]);
  });

  it.each([
    [600, 100, 50, 51, 3.7, 400, 32],
    [800, 80, 200, 215, 11, 540, 50],
  ])(
    "compares charging times across the gap on a %i km trip starting at %i percent",
    async (distance, start, fastKm, slowKm, maxPowerKw, nextKm, minutes) => {
      const fast = atKm(fastKm);
      const slow = chargerAt(slowKm, maxPowerKw);
      const input = trip(distance, start);
      const next = atKm(nextKm);
      const plan = await planCharges(input, onRoad([fast, slow, next]));
      expect(plan.warnings).toEqual([]);
      expect(plan.stops.map((s) => s.site.id)).toEqual([fast.id, next.id]);
      expect(plan.totalChargeSeconds).toBeLessThan(minutes * 60);
      expect(plan.stops[1]?.arriveSocKwh).toBeCloseTo(0.05 * 77, 1);
    },
  );

  it("compares faster alternatives even when the chosen stop reaches the next one comfortably", async () => {
    const input = { ...trip(750, 80), socArrivalMinKwh: 0.2 * 77 };
    const plan = await planCharges(input, onRoad([chargerAt(230, 11), atKm(270), atKm(490)]));
    expect(plan.stops.map((s) => s.site.id)).toEqual(["km270", "km490"]);
    expect(plan.totalChargeSeconds).toBeLessThan(45 * 60);
  });

  it.each([
    ["alone", []],
    ["beside a slow alternative", [chargerAt(214, 3.7)]],
  ])(
    "keeps a reachable charger %s when only the extra margin runs past closing",
    async (_, alternatives) => {
      const input = trip(700, 80);
      const first = { ...chargerAt(200, 50), openingHours: "Mo 00:00-12:50" };
      const cb = onRoad([first, ...alternatives, atKm(495)]);
      cb.isOpenThroughout.mockImplementation(
        async (_site, _from, until) => until.getTime() <= NOW + 170 * 60_000,
      );
      const estimate = await planCharges(input, cb);
      expect(estimate.stops.map((s) => s.site.id)).toEqual(["km200", "km495"]);
      expect(estimate.warnings).toEqual([]);
      expect(estimate.stops[0]?.departSocKwh).toBe(input.socTargetKwh);
      const route = withLegs(input.route, [200, 495, 700]);
      const plan = await planOnRoute(estimate, { ...input, route }, cb.isOpenThroughout);
      expect(plan.stops[0]?.mayBeClosed).toBe(true);
    },
  );

  it("keeps the detour margin when a faster top-up would arrive almost empty", async () => {
    const slower = chargerAt(45, 50);
    const plan = await planCharges(trip(600, 100), onRoad([atKm(30), slower, atKm(400)]));
    expect(plan.stops.map((s) => s.site.id)).toEqual(["km45", "km400"]);
    expect(plan.stops[1]?.arriveSocKwh).toBeCloseTo(0.05 * 77, 1);
  });

  it("avoids hours of extra charging just to keep the full detour margin", async () => {
    const input = trip(600, 100);
    const plan = await planCharges(input, onRoad([atKm(45), chargerAt(50, 3.7), atKm(405)]));
    expect(plan.stops.map((s) => s.site.id)).toEqual(["km45", "km405"]);
    expect(plan.totalChargeSeconds).toBeLessThan(35 * 60);
    const route = withLegs(input.route, [45, 405, 600]);
    const final = await planOnRoute(plan, { ...input, route }, undefined);
    expect(final.warnings).toContainEqual({ kind: "tight-margin", legIndex: 1 });
  });

  it("keeps a quick enough top-up with enough range in a crowded window", async () => {
    const short = [25, 26, 27, 28].map((km) => atKm(km));
    const slow = [51, 52, 53, 54].map((km) => chargerAt(km, 3.7));
    const sites = [...short, chargerAt(45, 50), ...slow, atKm(415)];
    for (const order of [sites, sites.toReversed()]) {
      const plan = await planCharges(trip(600, 100), onRoad(order));
      expect(plan.stops.map((s) => s.site.id)).toEqual(["km45", "km415"]);
      expect(plan.warnings).toEqual([]);
    }
  });

  it.each<[string, Partial<ChargingSite>, Partial<ChargingSite>]>([
    ["network", { operator: { name: "Ionity" } }, { operator: { name: "EnBW" } }],
    ["access", {}, { audience: "customers" }],
    ["price", { tariffs: [tariff("t", [energy(0.3)])] }, { tariffs: [tariff("t", [energy(0.6)])] }],
  ])("weighs the preceding stop's %s when comparing ways across a gap", async (_, good, bad) => {
    const preferred = atKm(230, { coordinates: [lngAt(230), 50 + 2 / 111.195], ...good });
    const input = {
      ...trip(700, 80),
      preferredNetworkKeys: new Set(["ionity"]),
      avoidedNetworkKeys: new Set(["enbw"]),
    };
    const plan = await planCharges(input, onRoad([preferred, atKm(228, bad), atKm(515)]));
    expect(plan.stops.map((s) => s.site.id)).toEqual(["km230", "km515"]);
  });

  it("weighs current occupancy at an imminent top-up before a long gap", async () => {
    const clear = atKm(50, { coordinates: [lngAt(50), 50 + 2 / 111.195] });
    const busy = withStatuses("km48", lngAt(48), ["occupied"]);
    const plan = await planCharges(trip(600, 100), onRoad([clear, busy, atKm(400)]));
    expect(plan.stops.map((s) => s.site.id)).toEqual(["km50", "km400"]);
  });

  it("prices a stop as intermediate once there is a faster charger ahead", async () => {
    const input = trip(700, 60);
    const sites = [atKm(205), chargerAt(355, 22), chargerAt(485, 22), chargerAt(495, 300)];
    const plan = await planCharges(input, onRoad(sites));
    expect(plan.stops.map((s) => s.site.id)).toEqual(["km205", "km355", "km495"]);
    expect(plan.stops[1]?.departSocKwh).toBe(input.socTargetKwh);
    expect(plan.totalChargeSeconds).toBeLessThan(120 * 60);
  });

  it.each([
    [600, 100, 30, 318, 150, 480, 11],
    [700, 80, 10, 200, 3.7, 495, 150],
  ])(
    "estimates the actual intermediate charge on a %i km road",
    async (km, start, reserve, first, firstKw, second, secondKw) => {
      const input = { ...trip(km, start), socArrivalMinKwh: reserve * 0.77 };
      const estimate = await planCharges(
        input,
        onRoad([chargerAt(first, firstKw), chargerAt(second, secondKw)]),
      );
      const route = withLegs(input.route, [first, second, km]);
      const final = await planOnRoute(estimate, { ...input, route }, undefined);
      expect(estimate.stops).toHaveLength(2);
      expect(Math.abs(final.totalChargeSeconds - estimate.totalChargeSeconds)).toBeLessThan(60);
    },
  );

  it("uses an earlier top-up when the longer session at the later site runs past closing", async () => {
    // At km 50 there are five minutes left, enough for a short top-up but not the gap.
    const cb = onRoad([atKm(45), atKm(50, { openingHours: "Mo 00:00-10:35" }), atKm(400)]);
    cb.isOpenThroughout.mockImplementation(
      async (_site, _from, until) => until.getTime() <= NOW + 35 * 60_000,
    );
    const plan = await planCharges(trip(600, 100), cb);
    expect(plan.warnings).toEqual([]);
    expect(plan.stops.map((s) => s.site.id)).toEqual(["km45", "km400"]);
  });

  it("can go back to an earlier normal stop if the preferred one closes during the extension", async () => {
    const earlier = atKm(200, {
      evses: [evse("earlier", { connectors: [connector("earlier/1", { maxPowerKw: 100 })] })],
    });
    const cb = onRoad([earlier, atKm(215, { openingHours: "Mo 00:00-12:29" }), atKm(540)]);
    cb.isOpenThroughout.mockImplementation(
      async (_site, _from, until) => until.getTime() <= NOW + 149 * 60_000,
    );
    const plan = await planCharges(trip(800, 80), cb);
    expect(plan.stops.map((s) => s.site.id)).toEqual(["km200", "km540"]);
    expect(plan.warnings).toEqual([]);
  });

  it("routes the only top-up that can cover a gap even when a town fills the matrix", async () => {
    const town = Array.from({ length: 100 }, (_, i) => atKm(25 + i / 10));
    const sites = [...town, atKm(50), atKm(415)];
    for (const order of [sites, sites.toReversed()]) {
      const cb = onRoad(order);
      const requestMatrix = vi.fn(cb.requestMatrix);
      const plan = await planCharges(trip(600, 100), { ...cb, requestMatrix });
      expect(plan.stops.map((s) => s.site.id)).toEqual(["km50", "km415"]);
      expect(plan.warnings).toEqual([]);
      for (const [from, to] of requestMatrix.mock.calls)
        expect(from.length * to.length).toBeLessThanOrEqual(100);
    }
  });

  it("uses the later arrival time when checking the next charger's hours", async () => {
    const cb = onRoad([atKm(150), atKm(390, { openingHours: "Mo 00:00-14:30" })]);
    cb.isOpenThroughout.mockImplementation(
      async (_site, _from, until) => until.getTime() <= NOW + 270 * 60_000,
    );
    const estimate = await planCharges(acrossGap(), cb);
    expect(cb.isOpenThroughout).toHaveBeenCalled();
    expect(estimate.stops.map((s) => s.site.id)).toEqual(["km150"]);
    expect(estimate.stops[0]?.departSocKwh).toBe(48);
  });

  it("keeps the normal charge when a nearer stop works", async () => {
    const estimate = await planCharges(acrossGap(570), onRoad([atKm(150), atKm(345), atKm(390)]));
    expect(estimate.stops.map((s) => s.site.id)).toEqual(["km150", "km345"]);
    expect(estimate.stops[0]?.departSocKwh).toBe(48);
  });

  it("rules out a gap that needs more than a full charge", async () => {
    const estimate = await planCharges(acrossGap(), onRoad([atKm(150), atKm(430)]));
    expect(estimate.stops.map((s) => s.site.id)).toEqual(["km150"]);
    expect(estimate.warnings).toContainEqual({ kind: "unreachable", afterStopIndex: 0 });
  });

  it("leaves a gap unreachable when the longer charge would run past closing time", async () => {
    const cb = onRoad([atKm(150, { openingHours: "Mo 00:00-11:45" }), atKm(390)]);
    cb.isOpenThroughout.mockImplementation(
      async (_site, _from, until) => until.getTime() <= NOW + 105 * 60_000,
    );
    const estimate = await planCharges(acrossGap(), cb);
    expect(estimate.stops.map((s) => s.site.id)).toEqual(["km150"]);
    expect(estimate.stops[0]?.departSocKwh).toBe(48);
    expect(estimate.warnings).toContainEqual({ kind: "unreachable", afterStopIndex: 0 });
  });

  it("bridges above the taper SoC on the final leg when needed to finish", async () => {
    // Small 20 kWh car, taper 80% (16 kWh). ~97 km route; one stop, after which the
    // remaining leg needs > taper but < a full battery → must charge above taper.
    const smallEv: EvVehicleSpec = {
      batteryKwh: 20,
      baseWhPerKm: 200,
      massTonnes: 1.5,
      maxDcKw: 100,
      maxAcKw: 11,
      vehicleTaperSocPct: 80,
      connectors: ["ccs2"],
    };
    const pts: [number, number][] = Array.from({ length: 5 }, (_, i) => [i * 0.339, 50]); // ≈97 km
    const shortRoute = {
      distance: 97_000,
      duration: 4800,
      geometry: pts,
      legs: [],
      steps: [],
      mode: "driving" as const,
    };
    const cb = {
      requestCorridorChargers: vi.fn().mockResolvedValue([site("mid", 0.4)]),
      requestMatrix: flatMatrix(60, 1),
    };
    const plan = await planCharges(
      {
        ...baseInput,
        route: shortRoute,
        vehicle: smallEv,
        socStartKwh: 12,
        socArrivalMinKwh: 2,
        socTargetKwh: 16,
      },
      cb,
    );
    expect(plan.stops).toHaveLength(1);
    expect(plan.stops[0]?.departSocKwh).toBeGreaterThan(16); // charged past the 80% taper to finish
  });

  it("prefers a charger with free stalls over a full one at similar detour (near-term)", async () => {
    const full = withStatuses("full", 0.3, ["occupied", "charging"]);
    const free = withStatuses("free", 0.31, ["available", "available"]);
    const cb = {
      requestCorridorChargers: vi.fn().mockResolvedValue([full, free]),
      requestMatrix: flatMatrix(),
    };
    // Low start SoC → first stop is reached soon (well within the availability horizon).
    const plan = await planCharges({ ...baseInput, socStartKwh: 18 }, cb);
    expect(plan.stops[0]?.site.id).toBe("free");
  });

  it("does not count a free stall that is kept for others", async () => {
    const mixed = withStatuses("mixed", 0.3, ["occupied", "available"]);
    const evses = mixed.evses.map((e, i) => (i ? { ...e, parkingRestrictions: ["employees"] } : e));
    const free = withStatuses("free", 0.31, ["available", "occupied"]);
    const cb = {
      requestCorridorChargers: vi.fn().mockResolvedValue([{ ...mixed, evses }, free]),
      requestMatrix: flatMatrix(),
    };
    const plan = await planCharges({ ...baseInput, socStartKwh: 18 }, cb);
    expect(plan.stops[0]?.site.id).toBe("free");
  });

  it("does not count a free stall for customers at an occupied public one", async () => {
    const mixed = withStatuses("mixed", 0.3, ["occupied", "available"]);
    const evses = mixed.evses.map((e, i) => (i ? { ...e, parkingRestrictions: ["customers"] } : e));
    const half = withStatuses("half", 0.31, ["available", "occupied"]);
    const cb = {
      requestCorridorChargers: vi.fn().mockResolvedValue([{ ...mixed, evses }, half]),
      requestMatrix: flatMatrix(),
    };
    const plan = await planCharges({ ...baseInput, socStartKwh: 18 }, cb);
    expect(plan.stops[0]?.site.id).toBe("half");
  });

  it("does not count a free stall the vehicle cannot charge at", async () => {
    const mixed = withStatuses("mixed", 0.3, ["occupied", "available"]);
    const type2 = [connector("ac", { standard: "IEC_62196_T2", current: "ac", maxPowerKw: 11 })];
    const evses = mixed.evses.map((e, i) => (i ? { ...e, connectors: type2 } : e));
    const half = withStatuses("half", 0.31, ["available", "occupied"]);
    const cb = {
      requestCorridorChargers: vi.fn().mockResolvedValue([{ ...mixed, evses }, half]),
      requestMatrix: flatMatrix(),
    };
    const dcOnly = { ...vehicle, maxAcKw: 0, connectors: ["ccs2" as const, "type2" as const] };
    const plan = await planCharges({ ...baseInput, vehicle: dcOnly, socStartKwh: 18 }, cb);
    expect(plan.stops[0]?.site.id).toBe("half");
  });

  it.each<[string, Partial<Evse>]>([
    [
      "a free plug the vehicle has no use for",
      {
        connectors: [
          connector("dual/ccs", { status: "unknown" }),
          connector("dual/type2", { standard: "IEC_62196_T2", current: "ac", status: "available" }),
        ],
      },
    ],
    ["a charge point that is still planned", { lifecycle: "planned", status: "available" }],
  ])("does not count %s", async (_, over) => {
    const mixed = withStatuses("mixed", 0.3, ["occupied"]);
    const evses = [...mixed.evses, evse("other", over)];
    const half = withStatuses("half", 0.31, ["available", "occupied"]);
    const cb = {
      requestCorridorChargers: vi.fn().mockResolvedValue([{ ...mixed, evses }, half]),
      requestMatrix: flatMatrix(),
    };
    const plan = await planCharges({ ...baseInput, socStartKwh: 18 }, cb);
    expect(plan.stops[0]?.site.id).toBe("half");
  });

  it("does not treat a stale status as current occupancy", async () => {
    const full = withStatuses("full", 0.3, ["occupied", "occupied"], true);
    const free = withStatuses("free", 0.31, ["available", "available"]);
    const cb = {
      requestCorridorChargers: vi.fn().mockResolvedValue([full, free]),
      requestMatrix: flatMatrix(),
    };
    const plan = await planCharges({ ...baseInput, socStartKwh: 18 }, cb);
    expect(plan.stops[0]?.site.id).toBe("full");
  });

  it("ignores occupancy for a far-future stop (state would be stale on arrival)", async () => {
    const full = withStatuses("full", 1.35, ["occupied"]);
    const free = withStatuses("free", 1.36, ["available"]);
    // "full" is occupied but a much shorter detour; "free" is empty but far.
    // targets order is [full, free, onward]; give "full" the cheap detour.
    const cb = {
      requestCorridorChargers: vi.fn().mockResolvedValue([full, free]),
      requestMatrix: vi.fn().mockImplementation(async (s: LngLat[], t: LngLat[]) =>
        s.map(() =>
          t.map((_: unknown, ti: number) => ({
            seconds: ti === 0 ? 60 : 300,
            km: ti === 0 ? 1 : 5,
          })),
        ),
      ),
    };
    // socStartKwh 40 → a stop is needed but the first divert is ~141 km in, an ETA
    // well beyond the availability horizon, so occupancy is NOT penalised and the
    // shorter detour ("full") must win.
    const plan = await planCharges({ ...baseInput, socStartKwh: 40 }, cb);
    expect(plan.stops[0]?.site.id).toBe("full");
  });

  it("departAt moves the arrival time used for tariffs; occupancy uses now", async () => {
    const night = energy(0.29, {
      days: ["MO", "TU", "WE", "TH", "FR"],
      startTime: "18:00",
      endTime: "08:00",
    });
    const priced = (id: string, lng: number, statuses: EvseStatus[]) => ({
      ...withStatuses(id, lng, statuses),
      tariffs: [tariff("t1", [night, energy(0.59)])],
    });
    const full = priced("full", 0.3, ["occupied"]);
    const free = priced("free", 0.31, ["available"]);
    const cb = {
      requestCorridorChargers: vi.fn().mockResolvedValue([full, free]),
      requestMatrix: flatMatrix(),
    };
    const input = { ...baseInput, socStartKwh: 18 };

    const leavingNow = await planCharges(input, cb);
    expect(leavingNow.stops[0]?.site.id).toBe("free");
    expect(leavingNow.stops[0]?.estimatedCost?.price).toEqual(eurPer(0.59, "kWh"));

    // Leaving at 20:00 the same Monday: the stop falls in the night window, and
    // occupancy read now says nothing about a stop ten hours ahead.
    const evening = await planCharges(
      { ...input, tripStartMs: Date.parse("2026-10-05T20:00:00+02:00") },
      cb,
    );
    expect(evening.stops[0]?.site.id).toBe("full");
    expect(evening.stops[0]?.estimatedCost?.price).toEqual(eurPer(0.29, "kWh"));
    expect(evening.stops[0]?.estimatedCost?.tariffId).toBe("t1");
  });

  it("favours a preferred network even at a modestly longer detour", async () => {
    const ionity = site("ionity", 1.35, { operator: { name: "IONITY GmbH" } });
    const other = site("other", 1.36, { operator: { name: "SomeCPO" } });
    // "other" has the shorter detour (ti=0); "ionity" is a bit farther (ti=1).
    const cb = {
      requestCorridorChargers: vi.fn().mockResolvedValue([other, ionity]),
      requestMatrix: vi.fn().mockImplementation(async (s: LngLat[], t: LngLat[]) =>
        s.map(() =>
          t.map((_: unknown, ti: number) => ({
            seconds: ti === 0 ? 60 : 180,
            km: ti === 0 ? 1 : 3,
          })),
        ),
      ),
    };
    const plan = await planCharges(
      {
        ...baseInput,
        socStartKwh: 30,
        preferredNetworkKeys: new Set(["ionity"]),
        avoidedNetworkKeys: new Set(),
      },
      cb,
    );
    expect(plan.stops[0]?.site.id).toBe("ionity");
  });

  it("avoids a network the user named by brand, not by its full registered name", async () => {
    const enbw = site("enbw", 1.35, { operator: { name: "EnBW mobility+ AG und Co.KG" } });
    const other = site("other", 1.36, { operator: { name: "SomeCPO" } });
    const cb = {
      requestCorridorChargers: vi.fn().mockResolvedValue([enbw, other]),
      // "enbw" is the shorter detour (ti=0), so only the avoid penalty can flip this.
      requestMatrix: vi.fn().mockImplementation(async (s: LngLat[], t: LngLat[]) =>
        s.map(() =>
          t.map((_: unknown, ti: number) => ({
            seconds: ti === 0 ? 60 : 180,
            km: ti === 0 ? 1 : 3,
          })),
        ),
      ),
    };
    const plan = await planCharges(
      {
        ...baseInput,
        socStartKwh: 30,
        preferredNetworkKeys: new Set(),
        avoidedNetworkKeys: new Set(["enbw"]),
      },
      cb,
    );
    expect(plan.stops[0]?.site.id).toBe("other");
  });

  it("treats an exclusive whitelist named by brand as covering the full operator name", async () => {
    const enbw = site("enbw", 1.35, { operator: { name: "EnBW mobility+ AG und Co.KG" } });
    const cb = {
      requestCorridorChargers: vi.fn().mockResolvedValue([enbw]),
      requestMatrix: flatMatrix(),
    };
    const plan = await planCharges(
      { ...baseInput, socStartKwh: 30, exclusiveNetworkKeys: new Set(["enbw"]) },
      cb,
    );
    expect(plan.stops[0]?.site.id).toBe("enbw");
    expect(plan.warnings.some((w) => w.kind === "no-allowed-network")).toBe(false);
  });

  it("keeps an avoided network when it is the only reachable option (soft, not a filter)", async () => {
    const only = site("only", 1.35, { operator: { name: "SomeCPO" } });
    const cb = {
      requestCorridorChargers: vi.fn().mockResolvedValue([only]),
      requestMatrix: flatMatrix(),
    };
    const plan = await planCharges(
      {
        ...baseInput,
        socStartKwh: 30,
        preferredNetworkKeys: new Set(),
        avoidedNetworkKeys: new Set(["somecpo"]),
      },
      cb,
    );
    expect(plan.stops[0]?.site.id).toBe("only"); // penalised but still chosen
  });

  it("prefers the cheaper of two comparable chargers", async () => {
    const cheap = site("cheap", 1.35, { tariffs: [tariff("t", [energy(0.39)])] });
    const pricey = site("pricey", 1.36, { tariffs: [tariff("t", [energy(0.79)])] });
    const cb = {
      requestCorridorChargers: vi.fn().mockResolvedValue([pricey, cheap]),
      requestMatrix: flatMatrix(),
    };
    const plan = await planCharges({ ...baseInput, socStartKwh: 30 }, cb);
    expect(plan.stops[0]?.site.id).toBe("cheap");
    expect(plan.stops[0]?.estimatedCost?.currency).toBe("EUR");
  });

  it("never lets price override a large detour, and ignores it when costWeight=0", async () => {
    const cheapFar = site("cheapFar", 1.4, { tariffs: [tariff("t", [energy(0.3)])] });
    const pricyNear = site("pricyNear", 1.35, { tariffs: [tariff("t", [energy(0.9)])] });
    // pricyNear (ti=0) is close; cheapFar (ti=1) is a 30-min detour.
    const cb = {
      requestCorridorChargers: vi.fn().mockResolvedValue([pricyNear, cheapFar]),
      requestMatrix: vi.fn().mockImplementation(async (s: LngLat[], t: LngLat[]) =>
        s.map(() =>
          t.map((_: unknown, ti: number) => ({
            seconds: ti === 0 ? 60 : 1800,
            km: ti === 0 ? 1 : 30,
          })),
        ),
      ),
    };
    const args = { ...baseInput, socStartKwh: 30 };
    const off = await planCharges({ ...args, costWeight: 0 }, cb);
    const on = await planCharges({ ...args, costWeight: 1 }, cb);
    expect(off.stops[0]?.site.id).toBe("pricyNear"); // price ignored → nearest wins
    expect(on.stops[0]?.site.id).toBe("pricyNear"); // capped (~6 min) penalty << 30-min detour
  });

  it("takes a charger for customers only when public ones cost much more time", async () => {
    const customers = site("customers", 1.35, { audience: "customers" });
    const choose = async (publicKw: number) => {
      const open = site("public", 1.36, {
        audience: "public",
        evses: [evse("p", { connectors: [connector("p/1", { maxPowerKw: publicKw })] })],
      });
      const cb = {
        requestCorridorChargers: vi.fn().mockResolvedValue([customers, open]),
        requestMatrix: flatMatrix(),
      };
      return (await planCharges({ ...baseInput, socStartKwh: 30 }, cb)).stops[0]?.site.id;
    };
    expect(await choose(100)).toBe("public");
    expect(await choose(22)).toBe("customers");
  });

  it("takes a site's charge point for customers when its public one does not do", async () => {
    const choose = async (publicKw: number, openForHours = 24) => {
      const at = (key: string, maxPowerKw: number, over: Partial<Evse> = {}) =>
        evse(key, { connectors: [connector(`${key}/1`, { maxPowerKw })], ...over });
      const evses = [
        at("public", publicKw),
        at("customers", 150, { parkingRestrictions: ["customers"] }),
      ];
      const cb = {
        ...onRoad([atKm(245, { openingHours: "Mo-Fr 08:00-18:00", evses })]),
        isOpenThroughout: async (_: ChargingSite, from: Date, until: Date) =>
          until.getTime() - from.getTime() < openForHours * 3_600_000,
      };
      const { stops } = await planCharges(trip(500, 80), cb);
      return [stops[0]?.evse.key, stops[0]?.customersOnly];
    };
    expect(await choose(22)).toEqual(["public", false]);
    expect(await choose(22, 1)).toEqual(["customers", true]);
    expect(await choose(1e-300)).toEqual(["customers", true]);
  });

  it.each([
    ["one such site", 1],
    ["more such sites than it asks distances for", 101],
  ])(
    "compares a site by its public charge point where that one does, with %s",
    async (_, count) => {
      const dc = (key: string, maxPowerKw: number, over: Partial<Evse> = {}) =>
        evse(key, { connectors: [connector(`${key}/1`, { maxPowerKw })], ...over });
      const mixed = Array.from({ length: count }, (_, i) =>
        site(`mixed${i}`, lngAt(240 + i / 100), {
          openingHours: "24/7",
          evses: [dc("public", 11), dc("customers", 150, { parkingRestrictions: ["customers"] })],
        }),
      );
      const publicOnly = site("public-only", lngAt(239), { evses: [dc("p", 50)] });
      const choose = async (publicIsOpen: boolean) => {
        const cb = {
          ...onRoad([...mixed, publicOnly]),
          // A session at the public 11 kW takes hours, one at the 150 kW for customers does not.
          isOpenThroughout: async (_: ChargingSite, from: Date, until: Date) =>
            publicIsOpen || until.getTime() - from.getTime() < 2 * 3_600_000,
        };
        const [stop] = (await planCharges(trip(500, 80), cb)).stops;
        return [stop?.site.id.replace(/\d+$/, ""), stop?.evse.key];
      };
      expect(await choose(true)).toEqual(["public-only", "p"]);
      // Without its public charge point, the one for customers is worth it again.
      expect(await choose(false)).toEqual(["mixed", "customers"]);
    },
  );

  it.each([1, 100, 101])(
    "routes each of %i sites once and rechecks both charge points on arrival",
    async (count) => {
      const mixed = atKm(240, {
        openingHours: "Mo 08:00-13:23",
        evses: [
          evse("public", { connectors: [connector("p", { maxPowerKw: 50 })] }),
          evse("customers", { parkingRestrictions: ["customers"] }),
        ],
      });
      // At 80 km/h on the estimated approach the public session ends shortly
      // after closing. The actual road is faster and the car finishes at 13:22.
      const slow = evse("slow", { connectors: [connector("slow/1", { maxPowerKw: 11 })] });
      const others = Array.from({ length: count - 1 }, (_, i) =>
        atKm(241 + i / 10, { evses: [slow] }),
      );
      const road = onRoad([mixed, ...others]);
      const requestMatrix = vi.fn(async (from: LngLat[], to: LngLat[]) => {
        const cells = await road.requestMatrix(from, to);
        // Only the mixed site is connected to this road.
        return cells.map((row, i) =>
          row.map((cell, j) =>
            from[i]?.[0] === mixed.coordinates[0] || to[j]?.[0] === mixed.coordinates[0]
              ? cell
              : null,
          ),
        );
      });
      const plan = await planCharges(trip(500, 80), {
        ...road,
        requestMatrix,
        isOpenThroughout: async (_site, _from, until) => until.getTime() <= NOW + 203 * 60_000,
      });
      expect(plan.stops.map((s) => s.evse.key)).toEqual(["public"]);
      expect(requestMatrix).toHaveBeenCalledTimes(2);
      for (const [i, [from, to]] of requestMatrix.mock.calls.entries()) {
        const sites = i === 0 ? to : from;
        expect(sites).toHaveLength(Math.min(100, count));
        expect(new Set(sites.map(([lng]) => lng)).size).toBe(sites.length);
      }
    },
  );

  it("asks for the opening hours of exactly the session it plans", async () => {
    // The rest of the trip needs more than the preferred 80 %, so the session is longer.
    const cb = onRoad([atKm(200, { openingHours: "Mo-Fr 08:00-18:00" })]);
    const plan = await planCharges(trip(520, 90), cb);
    const [stop] = plan.stops;
    expect(stop?.departSocKwh).toBeGreaterThan(61.6);
    const [, from, until] = cb.isOpenThroughout.mock.lastCall ?? [];
    const arrivalMs = NOW + 200 * 36_000;
    expect(Math.abs((from?.getTime() ?? 0) - arrivalMs)).toBeLessThan(1_000);
    expect(until?.getTime()).toBeCloseTo(
      (from?.getTime() ?? 0) + (stop?.chargeSeconds ?? 0) * 1000,
      -1,
    );
  });

  it("passes over a charger whose hours or exceptions close it during the session", async () => {
    // Around 12:27 to 12:55: the car reaches km 245 after 2 h 27 min.
    const choose = async (over: Partial<ChargingSite>, isOpen = true) => {
      const listed = atKm(245, { openingHours: "Mo-Fr 08:00-18:00", ...over });
      const slower = site("slower", lngAt(244), {
        evses: [evse("s", { connectors: [connector("s/1", { maxPowerKw: 100 })] })],
      });
      const cb = { ...onRoad([listed, slower]), isOpenThroughout: vi.fn(async () => isOpen) };
      const plan = await planCharges(trip(500, 80), cb);
      return { id: plan.stops[0]?.site.id, asked: cb.isOpenThroughout.mock.calls as unknown[][] };
    };
    const during = (start: string, end: string, open: boolean) => ({
      openingHoursExceptions: [
        { start: `2026-10-05T${start}:00+02:00`, end: `2026-10-05T${end}:00+02:00`, open },
      ],
    });
    expect((await choose({})).id).toBe("km245");
    expect((await choose({}, false)).id).toBe("slower");
    expect((await choose({ chargingWhenClosed: true }, false)).id).toBe("km245");
    expect((await choose(during("12:35", "12:40", false))).id).toBe("slower");
    expect((await choose(during("08:00", "12:20", false))).id).toBe("km245");
    // Open for the holiday: its hours do not count while that lasts.
    expect((await choose(during("08:00", "18:00", true), false)).id).toBe("km245");
    expect((await choose(during("08:00", "12:35", true), false)).id).toBe("slower");
    const { asked } = await choose(during("08:00", "12:35", true));
    expect(asked[0]?.[1]).toEqual(new Date("2026-10-05T12:35:00+02:00"));
  });

  it("finds the open charger behind more closed ones than it asks distances for", async () => {
    const closed = Array.from({ length: 100 }, (_, i) =>
      site(`closed${i}`, lngAt(240 + i / 100), { openingHours: "off" }),
    );
    const open = site("open", lngAt(250), {
      evses: [evse("o", { connectors: [connector("o/1", { maxPowerKw: 50 })] })],
    });
    const cb = { ...onRoad([...closed, open]), isOpenThroughout: async () => false };
    const plan = await planCharges(trip(500, 80), cb);
    expect(plan.stops.map((s) => s.site.id)).toEqual(["open"]);
  });

  it("requests no distances for a place where no charger is within reach", async () => {
    // The charge lasts for 302 km, and they are 28 km beside the road from km 275 on.
    const far = Array.from({ length: 101 }, (_, i) => ({
      ...site(`far${i}`, lngAt(275 + i / 200)),
      coordinates: [lngAt(275 + i / 200), 50 + 28 / 111.195] as LngLat,
    }));
    const road = onRoad([...far, atKm(175)]);
    const requestMatrix = vi.fn(road.requestMatrix);
    const plan = await planCharges(trip(500, 80), { ...road, requestMatrix });
    expect(plan.stops.map((s) => s.site.id)).toEqual(["km175"]);
    expect(requestMatrix.mock.calls.filter(([from, to]) => !from.length || !to.length)).toEqual([]);
  });

  it("exclusive mode is a hard whitelist and warns when it leaves nothing", async () => {
    const ionity = site("ionity", 1.35, { operator: { name: "Ionity" } });
    const cb = {
      requestCorridorChargers: vi.fn().mockResolvedValue([ionity]),
      requestMatrix: flatMatrix(),
    };
    const base = { ...baseInput, socStartKwh: 30 };
    const ok = await planCharges({ ...base, exclusiveNetworkKeys: new Set(["ionity"]) }, cb);
    expect(ok.stops[0]?.site.id).toBe("ionity");
    const blocked = await planCharges({ ...base, exclusiveNetworkKeys: new Set(["fastned"]) }, cb);
    expect(blocked.stops).toHaveLength(0);
    expect(blocked.warnings.some((w) => w.kind === "no-allowed-network")).toBe(true);
  });
});

describe("planOnRoute", () => {
  const input = trip(750, 80);
  const chargers = [247, 515].map((km) =>
    atKm(km, { openingHours: "24/7", tariffs: [tariff("t", [energy(0.5)])] }),
  );
  const estimated = () => planCharges(input, onRoad(chargers));
  const onLegs = async (
    endsKm: number[],
    isOpenThroughout: PlanCallbacks["isOpenThroughout"] = async () => true,
  ) =>
    planOnRoute(
      await estimated(),
      { ...input, route: withLegs(input.route, endsKm) },
      isOpenThroughout,
    );

  it.each([
    ["2026-01-11T02:59:30+01:00", "03:00", 30],
    // The clock jumps from 01:59 to 03:00, or back from 02:59 to 02:00.
    ["2026-03-29T01:55:00+01:00", "03:00", 300],
    ["2026-10-25T02:55:00+02:00", "03:00", 3900],
    // The early rate ends in the skipped hour, or resumes for ten minutes in the repeated hour.
    ["2026-03-29T01:55:00+01:00", "02:10", 300],
    ["2026-10-25T02:55:00+02:00", "02:10", 600],
  ] as const)(
    "prices a charge starting at %s across the station's %s rate change",
    async (at, endTime, earlySeconds) => {
      const station = atKm(250, {
        timeZone: "Europe/Paris",
        tariffs: [
          tariff("hourly", [
            { components: [{ type: "time", price: 6 }], restrictions: { endTime } },
            { components: [{ type: "time", price: 18 }] },
          ]),
        ],
      });
      const journey = { ...trip(500, 80), tripStartMs: Date.parse(at) - 250 * 36_000 };
      const estimate = await planCharges(journey, onRoad([station]));
      const plan = await planOnRoute(
        estimate,
        { ...journey, route: withLegs(journey.route, [250, 500]) },
        undefined,
      );
      const [stop] = plan.stops;
      if (!stop) throw new Error("expected a charge at km 250");
      const early = Math.min(earlySeconds, stop.chargeSeconds);
      expect(stop.estimatedCost?.amount).toBeCloseTo(
        (6 * early + 18 * (stop.chargeSeconds - early)) / 3600,
      );
    },
  );

  it("leaves the sessions as they are on the road they were planned on", async () => {
    const estimate = await estimated();
    const plan = await onLegs([247, 515, 750]);
    expect(plan.warnings).toEqual([]);
    expect(Math.abs(plan.totalChargeSeconds - estimate.totalChargeSeconds)).toBeLessThan(10);
    for (const [i, { estimatedCost }] of plan.stops.entries())
      expect(estimatedCost?.amount).toBeCloseTo(estimate.stops[i]?.estimatedCost?.amount ?? 0, 1);
    const lastKwh = plan.stops[1]?.departSocKwh ?? 0;
    expect(plan.arrivalSocKwh).toBeCloseTo(lastKwh - 235 * KWH_PER_KM, 1);
  });

  it("charges on the way what a longer next leg needs", async () => {
    const isOpen = vi.fn(async (_: ChargingSite, _from: Date, _until: Date) => true);
    const { stops, warnings } = await onLegs([217, 517, 750], isOpen);
    const [first, second] = stops;
    expect(warnings).toEqual([]);
    expect(first?.arriveSocKwh).toBeCloseTo(61.6 - 217 * KWH_PER_KM, 1);
    // 80 % of the battery does not last for 300 km with 5 % to spare.
    expect(first?.departSocKwh).toBeCloseTo(300 * KWH_PER_KM + 0.05 * 77, 1);
    expect(second?.arriveSocKwh).toBeCloseTo(0.05 * 77, 1);
    const secondMs = NOW + 517 * 36_000 + (first?.chargeSeconds ?? 0) * 1000;
    const [, from, until] = isOpen.mock.lastCall ?? [];
    expect(isOpen).toHaveBeenCalledTimes(2);
    expect(Math.abs((from?.getTime() ?? 0) - secondMs)).toBeLessThan(10);
    expect(Math.abs((until?.getTime() ?? 0) - secondMs)).toBeCloseTo(
      (second?.chargeSeconds ?? 0) * 1000,
      -1,
    );
  });

  it("warns when the final road leg needs a longer charge that runs past closing", async () => {
    // At km 235, the 18 km approach makes the estimate allow 383 km to finish.
    // The road out cuts across to the destination in 366 km, within a full charge.
    const journey = trip(600, 80);
    const charger = atKm(235, {
      coordinates: [lngAt(235), 50 + 18 / 111.195],
      openingHours: "Mo 00:00-13:00",
    });
    // Arrive at 12:32. Charging to 80% ends before 13:00, a full charge after it.
    const cb = onRoad([charger]);
    const isOpen = cb.isOpenThroughout.mockImplementation(
      async (_site, _from, until) => until.getTime() <= NOW + 180 * 60_000,
    );
    const estimate = await planCharges(journey, cb);
    expect(estimate.warnings).toContainEqual({ kind: "unreachable", afterStopIndex: 0 });
    expect(estimate.stops[0]?.departSocKwh).toBeCloseTo(journey.socTargetKwh);
    const route = withLegs(trip(619, 80).route, [253, 619]);
    const plan = await planOnRoute(estimate, { ...journey, route }, isOpen);
    expect(plan.warnings).toEqual([{ kind: "below-reserve" }]);
    expect(plan.stops[0]?.mayBeClosed).toBe(true);
    expect(plan.stops[0]?.departSocKwh).toBe(77);
    expect(plan.arrivalSocKwh).toBeCloseTo(77 - 366 * KWH_PER_KM, 1);
    expect(plan.totalChargeSeconds).toBeGreaterThan(estimate.totalChargeSeconds);
    const [, from, until] = isOpen.mock.lastCall ?? [];
    expect((until?.getTime() ?? 0) - (from?.getTime() ?? 0)).toBeCloseTo(
      plan.totalChargeSeconds * 1000,
      -1,
    );
    expect(estimate.warnings).toContainEqual({ kind: "unreachable", afterStopIndex: 0 });
  });

  it("rejects a charger known to close during the intermediate stop", async () => {
    // The usual session starts at 12:21 and needs about 19 minutes.
    const cb = onRoad([atKm(235, { openingHours: "Mo 00:00-12:30" }), atKm(515)]);
    cb.isOpenThroughout.mockImplementation(
      async (_site, _from, until) => until.getTime() <= NOW + 150 * 60_000,
    );
    const plan = await planCharges(trip(750, 80), cb);
    expect(plan.stops).toEqual([]);
    expect(plan.warnings).toContainEqual({ kind: "unreachable", afterStopIndex: -1 });
  });

  it("only lifts the network warning if the allowed stop covers the final road leg", async () => {
    const journey = { ...trip(600, 80), exclusiveNetworkKeys: new Set(["ionity"]) };
    const cb = onRoad([
      atKm(220, { operator: { name: "Ionity" } }),
      atKm(480, { operator: { name: "EnBW" } }),
    ]);
    const estimate = await planCharges(journey, cb);
    const warning = { kind: "no-allowed-network", afterStopIndex: 0 };
    expect(estimate.warnings).toEqual([warning]);
    const via = (ends: number[], geometry = journey.route.geometry) =>
      planOnRoute(
        estimate,
        { ...journey, route: withLegs({ ...journey.route, geometry }, ends) },
        undefined,
      );
    for (const legs of [[], [220, 600], [0, 0], [600, 600]]) {
      const plan = await via(legs);
      expect(plan.warnings).toContainEqual(warning);
      expect(plan.arrivalSocKwh).toBeUndefined();
    }
    expect((await via([240, 600], [])).warnings).toEqual([warning]);
    const plan = await via([240, 600]);
    expect(plan.stops.map((stop) => stop.site.id)).toEqual(["km220"]);
    expect(plan.warnings).toEqual([{ kind: "below-reserve" }]);
    expect(plan.arrivalSocKwh).toBeCloseTo(77 - 360 * KWH_PER_KM, 1);
  });

  it("goes on from the charger after a leg that takes more than the car has", async () => {
    const { stops, warnings, arrivalSocKwh } = await onLegs([310, 515, 750]);
    expect(arrivalSocKwh).toBeUndefined();
    expect(warnings).toEqual([{ kind: "unreachable", afterStopIndex: -1 }]);
    expect(stops.map(({ arriveSocKwh }) => Math.round(arriveSocKwh))).toEqual([0, 20]);
  });

  it("does not take a leg for possible that needs a little more than the car has", async () => {
    const direct = { ...trip(200, 80), socArrivalMinKwh: 0 };
    const empty = { stops: [], warnings: [], totalChargeSeconds: 0, totalEnergyKwh: 0 };
    const { totalEnergyKwh } = await planOnRoute(empty, direct, undefined);
    const leaving = async (kwh: number) =>
      (await planOnRoute(empty, { ...direct, socStartKwh: kwh }, undefined)).warnings;
    const missing = await leaving(totalEnergyKwh - 0.048);
    expect(missing).toEqual([{ kind: "unreachable", afterStopIndex: -1 }]);
    expect(await leaving(totalEnergyKwh)).toEqual([{ kind: "tight-margin", legIndex: 0 }]);
    expect(await leaving(totalEnergyKwh + 77 * 0.051)).toEqual([]);
  });
});

describe("pickEvses", () => {
  it("an out-of-order EVSE is skipped and a fresh available one at equal power is preferred", () => {
    const at = new Date(NOW - 60_000).toISOString();
    const s = site("s", 1, {
      evses: [
        evse("broken", {
          status: "out_of_order",
          statusAt: at,
          connectors: [connector("b/1", { maxPowerKw: 300 })],
        }),
        evse("busy", { status: "occupied", statusAt: at }),
        evse("stale", { status: "available", statusAt: at, stale: true }),
        evse("free", { status: "available", statusAt: at }),
        evse("slow", {
          status: "available",
          statusAt: at,
          connectors: [connector("s/1", { maxPowerKw: 50 })],
        }),
      ],
    });
    const pick = pickEvse(s, vehicle);
    expect(pick?.evse.key).toBe("free");
    expect(pick?.standard).toBe("ccs2");
    expect(pick?.powerKw).toBe(150);
  });

  it("goes by the plugs the vehicle can use for what a charge point is doing", () => {
    const dual = (key: string, ccs: EvseStatus, type2: EvseStatus) =>
      evse(key, {
        connectors: [
          connector(`${key}/type2`, { standard: "IEC_62196_T2", current: "ac", status: type2 }),
          connector(`${key}/ccs`, { status: ccs }),
        ],
      });
    const freeForOthers = dual("others", "unknown", "available");
    const free = dual("free", "available", "unknown");
    expect(pickEvse(site("s", 1, { evses: [freeForOthers, free] }), vehicle)?.evse.key).toBe(
      "free",
    );
    // A broken plug it does not need is no reason to pass the charge point over.
    const brokenForOthers = dual("broken", "unknown", "out_of_order");
    expect(pickEvse(site("s", 1, { evses: [brokenForOthers] }), vehicle)?.evse.key).toBe("broken");
  });

  it("prefers the highest power over a free charge point", () => {
    const at = new Date(NOW - 60_000).toISOString();
    const s = site("s", 1, {
      evses: [
        evse("free", {
          status: "available",
          statusAt: at,
          connectors: [connector("f/1", { maxPowerKw: 50 })],
        }),
        evse("busy", { status: "charging", statusAt: at }),
      ],
    });
    expect(pickEvse(s, vehicle)?.evse.key).toBe("busy");
  });

  it("compares connectors by the power the vehicle charges at", () => {
    const at = new Date(NOW - 60_000).toISOString();
    const plug = (key: string, standard: string, current: "ac" | "dc", maxPowerKw: number) =>
      connector(key, { standard, current, maxPowerKw });
    const [ac, dc] = [
      plug("ac", "IEC_62196_T2", "ac", 43),
      plug("dc", "IEC_62196_T2_COMBO", "dc", 25),
    ];
    const both = site("s", 1, { evses: [evse("e", { connectors: [ac, dc] })] });
    const car = (maxAcKw: number): EvVehicleSpec => ({
      ...vehicle,
      maxAcKw,
      connectors: ["ccs2", "type2"],
    });
    expect(pickEvse(both, car(11))?.connector.key).toBe("dc");
    expect(pickEvse(both, car(43))?.connector.key).toBe("ac");
    // A 300 kW connector takes this vehicle no faster than the free one with 150 kW.
    const fast = [connector("f/1", { maxPowerKw: 300 })];
    const stalls = [
      evse("busy", { status: "occupied", statusAt: at, connectors: fast }),
      evse("free", { status: "available", statusAt: at }),
    ];
    expect(pickEvse(site("s", 1, { evses: stalls }), vehicle)?.evse.key).toBe("free");
    // Without a charger for alternating current on board, the socket gives nothing.
    const socket = site("s", 1, { evses: [evse("e", { connectors: [ac] })] });
    expect(pickEvse(socket, car(0))).toBeNull();
  });

  it("a CCS1 connector does not serve a CCS2-only vehicle", () => {
    const s = site("s", 1, {
      evses: [evse("e", { connectors: [connector("e/1", { standard: "IEC_62196_T1_COMBO" })] })],
    });
    expect(pickEvse(s, vehicle)).toBeNull();
  });

  it("skips closed and planned sites, planned charge points and connectors without power", () => {
    expect(pickEvse(site("s", 1, { closed: true }), vehicle)).toBeNull();
    expect(pickEvse(site("s", 1, { planned: true }), vehicle)).toBeNull();
    expect(
      pickEvse(site("s", 1, { evses: [evse("e", { lifecycle: "planned" })] }), vehicle),
    ).toBeNull();
    expect(
      pickEvse(site("s", 1, { evses: [evse("e", { status: "removed" })] }), vehicle),
    ).toBeNull();
    expect(
      pickEvse(
        site("s", 1, {
          evses: [evse("e", { connectors: [connector("e/1", { maxPowerKw: undefined })] })],
        }),
        vehicle,
      ),
    ).toBeNull();
  });

  it("skips sites a driver passing by may not use, as stated by their audience", () => {
    const usable = (["public", "customers", "unknown", undefined] as const).map((audience) =>
      pickEvse(site("s", 1, { audience }), vehicle),
    );
    expect(usable.every((pick) => pick !== null)).toBe(true);
    for (const audience of ["private", "permit", "restricted"] as const)
      expect(pickEvse(site("s", 1, { audience }), vehicle)).toBeNull();
  });

  it("skips charge points whose parking is not for a driver passing by", () => {
    const fast = (parkingRestrictions: string[]) =>
      evse("fast", {
        parkingRestrictions,
        connectors: [connector("f/1", { maxPowerKw: 300 })],
      });
    const pick = (...restrictions: string[]) =>
      pickEvse(site("s", 1, { evses: [fast(restrictions), evse("slow")] }), vehicle)?.evse.key;
    expect(pick()).toBe("fast");
    expect(pick("ev_only", "plugged")).toBe("fast");
    for (const code of ["customers", "disabled", "employees", "motorcycles", "taxis", "tenants"])
      expect(pick("ev_only", code)).toBe("slow");
    const only = (code: string) => pickEvse(site("s", 1, { evses: [fast([code])] }), vehicle);
    expect(only("employees")).toBeNull();
    expect(only("customers")?.evse.key).toBe("fast");
    const both = site("s", 1, { evses: [fast(["customers"]), evse("slow")] });
    expect(pickEvses(both, vehicle).map((picked) => picked.evse.key)).toEqual(["slow", "fast"]);
  });

  it("lets a vehicle with a Tesla inlet use a NACS connector", () => {
    const tesla: EvVehicleSpec = { ...vehicle, connectors: ["tesla_ccs", "ccs2"] };
    const s = site("s", 1, {
      evses: [
        evse("e", { connectors: [connector("e/1", { standard: "TESLA_S", maxPowerKw: 250 })] }),
      ],
    });
    expect(pickEvse(s, tesla)).toMatchObject({ standard: "nacs", powerKw: 250 });
  });
});

describe("tariffMatches", () => {
  const conn = connector("e/1");
  const session = (over: Partial<Parameters<typeof tariffMatches>[1]> = {}) => ({
    connector: conn,
    powerKw: 150,
    arrivalLocal: monday("10:00"),
    addedKwh: 30,
    chargeSeconds: 1200,
    arriveSocPct: 20,
    departSocPct: 70,
    ...over,
  });

  it("a weekday 18:00–08:00 rate applies at 19:30 and not at 10:00 station time", () => {
    const night = energy(0.29, {
      days: ["MO", "TU", "WE", "TH", "FR"],
      startTime: "18:00",
      endTime: "08:00",
    });
    expect(tariffMatches(night, session({ arrivalLocal: monday("19:30") }))).toBe(true);
    expect(tariffMatches(night, session({ arrivalLocal: monday("10:00") }))).toBe(false);
    expect(tariffMatches(night, session({ arrivalLocal: monday("08:00") }))).toBe(false);
    expect(
      tariffMatches(
        night,
        session({ arrivalLocal: { date: "2026-10-04", time: "19:30", day: "SU" } }),
      ),
    ).toBe(false);
  });

  it("checks the after-midnight part of a window against the day it started", () => {
    const night = energy(0.29, {
      days: ["MO", "TU", "WE", "TH", "FR"],
      startTime: "18:00",
      endTime: "08:00",
    });
    const at = (date: string, day: "MO" | "TU" | "SA", time: string) =>
      session({ arrivalLocal: { date, time, day } });
    // Monday 03:00 belongs to Sunday night; Tuesday and Saturday 03:00 to Monday and Friday nights.
    expect(tariffMatches(night, at("2026-10-05", "MO", "03:00"))).toBe(false);
    expect(tariffMatches(night, at("2026-10-06", "TU", "03:00"))).toBe(true);
    expect(tariffMatches(night, at("2026-10-10", "SA", "03:00"))).toBe(true);
  });

  it("checks dates, power, and current only where the connector states amperage", () => {
    expect(tariffMatches(energy(1, { startDate: "2026-10-06" }), session())).toBe(false);
    expect(tariffMatches(energy(1, { endDate: "2026-10-05" }), session())).toBe(false);
    expect(
      tariffMatches(energy(1, { startDate: "2026-10-05", endDate: "2026-10-06" }), session()),
    ).toBe(true);
    expect(tariffMatches(energy(1, { minPowerKw: 50 }), session({ powerKw: 22 }))).toBe(false);
    expect(tariffMatches(energy(1, { maxPowerKw: 50 }), session({ powerKw: 150 }))).toBe(false);
    expect(tariffMatches(energy(1, { minCurrentA: 100 }), session())).toBe(true);
    expect(
      tariffMatches(
        energy(1, { minCurrentA: 100 }),
        session({ connector: connector("e/1", { maxAmperage: 32 }) }),
      ),
    ).toBe(false);
  });

  it("never applies a reservation element", () => {
    expect(tariffMatches(energy(1, { reservation: "RESERVATION" }), session())).toBe(false);
  });

  it.each(["booking", "booking_expires", "booking_cancellation_fees", "booking_overtime"])(
    "excludes %s from a stop without a booking",
    (booking) => {
      expect(tariffMatches(energy(1, { booking }), session())).toBe(false);
    },
  );
});

describe("estimateSessionCost", () => {
  const facts = (over: Partial<Parameters<typeof estimateSessionCost>[2]> = {}) => ({
    powerKw: 150,
    arrivalLocal: monday("10:00"),
    addedKwh: 20,
    chargeSeconds: 1800,
    arriveSocPct: 20,
    departSocPct: 60,
    ...over,
  });
  const pickOn = (s: ChargingSite) => {
    const pick = pickEvse(s, vehicle);
    if (!pick) throw new Error("no pick");
    return pick;
  };

  it("sums the first matching element of each component, by quantity, adding VAT", () => {
    const s = site("s", 1, {
      tariffs: [
        tariff(
          "t",
          [
            {
              components: [
                { type: "energy", price: 0.5, vatPct: 20 },
                { type: "time", price: 6, vatPct: 20 },
              ],
            },
            {
              components: [
                { type: "energy", price: 9 },
                { type: "flat", price: 1, vatPct: 20 },
                { type: "idle", price: 50 },
              ],
            },
          ],
          { priceIncludesVat: false },
        ),
      ],
    });
    // (0.5 × 20 kWh + 6 × 0.5 h + 1) × 1.2 = 16.8
    const cost = estimateSessionCost(s, pickOn(s), facts());
    expect(cost?.amount).toBeCloseTo(16.8);
    expect(cost).toMatchObject({ currency: "EUR", tariffId: "t", price: eurPer(0.6, "kWh") });
  });

  it("leaves a booking cancellation fee out of the drive-up price", () => {
    const s = site("s", 1, {
      tariffs: [
        tariff("t", [
          {
            components: [{ type: "flat", price: 5 }],
            restrictions: { booking: "booking_cancellation_fees" },
          },
          energy(0.5),
        ]),
      ],
    });
    expect(estimateSessionCost(s, pickOn(s), facts())?.amount).toBeCloseTo(10);
  });

  /** Tesla's French tariff: the fee is free for five minutes, then €30/h. */
  const congested = (over: EnergyTariffRestrictions = {}) =>
    site("s", 1, {
      tariffs: [
        tariff("t", [
          {
            components: [{ type: "congestion_time", price: 0, stepSize: 60 }],
            restrictions: { ...over, maxDurationSec: 300 },
          },
          {
            components: [{ type: "congestion_time", price: 30, stepSize: 60 }],
            restrictions: over,
          },
          energy(0.5),
        ]),
      ],
    });

  it.each([
    ["ends below the fee's battery level", 20, 79, false],
    ["ends at the fee's battery level, but for rounding", 20, 80 + 1e-9, false],
    ["passes the fee's battery level", 20, 90, true],
    ["starts above the fee's battery level", 85, 95, true],
  ])("leaves out a congestion fee and notes it when the charge %s", (_, from, to, noted) => {
    const s = congested({ minVehicleSocPct: 80, minCongestionPct: 90 });
    const cost = estimateSessionCost(s, pickOn(s), facts({ arriveSocPct: from, departSocPct: to }));
    expect(cost?.amount).toBeCloseTo(10);
    expect(cost?.mayAddCongestionFee).toBe(noted ? true : undefined);
  });

  it("notes a congestion fee whose operator does not say when it applies", () => {
    const s = congested();
    expect(estimateSessionCost(s, pickOn(s), facts())).toMatchObject({ mayAddCongestionFee: true });
  });

  it("does not note a congestion fee that is free or for booked drivers", () => {
    for (const element of [
      { components: [{ type: "congestion_time" as const, price: 0 }] },
      {
        components: [{ type: "congestion_time" as const, price: 30 }],
        restrictions: { booking: "booking" },
      },
    ]) {
      const s = site("s", 1, { tariffs: [tariff("t", [element, energy(0.5)])] });
      expect(estimateSessionCost(s, pickOn(s), facts())).not.toHaveProperty("mayAddCongestionFee");
    }
  });

  it("prices the part of a charge above a battery level at its own rate", () => {
    const s = site("s", 1, {
      tariffs: [tariff("t", [energy(1, { minVehicleSocPct: 80 }), energy(0.5)])],
    });
    // Half of the 20 kWh are charged above 80%.
    const cost = estimateSessionCost(s, pickOn(s), facts({ arriveSocPct: 70, departSocPct: 90 }));
    expect(cost?.amount).toBeCloseTo(15);
    expect(estimateSessionCost(s, pickOn(s), facts())?.amount).toBeCloseTo(10);
    const below = site("s", 1, { tariffs: [tariff("t", [energy(0.5, { maxVehicleSocPct: 80 })])] });
    expect(estimateSessionCost(below, pickOn(below), facts())?.amount).toBeCloseTo(10);
    expect(estimateSessionCost(below, pickOn(below), facts({ departSocPct: 90 }))).toBeNull();
  });

  it("gives no price when the charge's own rate depends on how busy the site is", () => {
    const at = (restrictions: EnergyTariffRestrictions, over = {}) => {
      const s = site("s", 1, { tariffs: [tariff("t", [energy(1, restrictions), energy(0.5)])] });
      return estimateSessionCost(s, pickOn(s), facts(over));
    };
    expect(at({ minCongestionPct: 90 })).toBeNull();
    expect(at({ maxCongestionPct: 50 })).toBeNull();
    expect(at({ minCongestionPct: 0 })?.amount).toBeCloseTo(20);
    // The charge never reaches the battery level that rate starts at.
    expect(at({ minCongestionPct: 90, minVehicleSocPct: 80 })?.amount).toBeCloseTo(10);
    expect(at({ minCongestionPct: 90, minVehicleSocPct: 80 }, { departSocPct: 90 })).toBeNull();
  });

  describe("a congestion fee", () => {
    const fee = (price: number, restrictions?: EnergyTariffRestrictions) => ({
      components: [{ type: "congestion_time" as const, price }],
      ...(restrictions ? { restrictions } : {}),
    });
    const noted = (
      elements: EnergyTariff["elements"],
      over: Parameters<typeof facts>[0] = { arriveSocPct: 85, departSocPct: 95 },
    ) => {
      const s = site("s", 1, { tariffs: [tariff("t", [...elements, energy(0.5)])] });
      return estimateSessionCost(s, pickOn(s), facts(over))?.mayAddCongestionFee ?? false;
    };

    it("is not noted for a charge within its free minutes", () => {
      const french = [
        fee(0, { minVehicleSocPct: 80, minCongestionPct: 90, maxDurationSec: 300 }),
        fee(30, { minVehicleSocPct: 80, minCongestionPct: 90 }),
      ];
      const above = { arriveSocPct: 85, departSocPct: 88 };
      expect(noted(french, { ...above, chargeSeconds: 240 })).toBe(false);
      expect(noted(french, { ...above, chargeSeconds: 300.00000000000006 })).toBe(false);
      expect(noted(french, { ...above, chargeSeconds: 360 })).toBe(true);
      expect(noted(french, { ...above, addedKwh: 0, chargeSeconds: 0 })).toBe(false);
    });

    it("is not noted outside its days and hours", () => {
      expect(noted([fee(30, { days: ["TU"] })])).toBe(false);
      const night = [fee(30, { startTime: "22:00", endTime: "06:00" })];
      expect(noted(night)).toBe(false);
      expect(noted(night, { arrivalLocal: monday("21:45"), chargeSeconds: 1800 })).toBe(true);
    });

    it("is ruled out by an earlier free price only where that one covers it", () => {
      expect(noted([fee(0), fee(30)])).toBe(false);
      expect(noted([fee(30), fee(0)])).toBe(true);
      const busy = fee(30, { minCongestionPct: 90 });
      expect(noted([fee(0, { minCongestionPct: 80 }), busy])).toBe(false);
      expect(noted([fee(0, { maxCongestionPct: 90 }), busy])).toBe(true);
    });
  });

  it("ignores a rate for busy times that an earlier one or its days rule out", () => {
    const busy = (over: EnergyTariffRestrictions = {}) =>
      energy(1, { minCongestionPct: 90, ...over });
    const member = tariff("member", [energy(0.1)], { type: "member" });
    for (const elements of [
      [energy(0.5), busy()],
      [busy({ days: ["WE"] }), energy(0.5)],
      [energy(1, { maxCongestionPct: 0 }), energy(0.5)],
    ]) {
      const s = site("s", 1, { tariffs: [tariff("t", elements, { type: "ad_hoc" }), member] });
      const cost = estimateSessionCost(s, pickOn(s), facts());
      expect(cost).toMatchObject({ tariffId: "t" });
      expect(cost?.amount).toBeCloseTo(10);
    }
  });

  it("reads a charge to 80% as ending there, whatever the rounding of its energy", () => {
    const departSocPct = ((82 * 0.8) / 82) * 100;
    expect(departSocPct).toBeGreaterThan(80);
    const below = site("s", 1, { tariffs: [tariff("t", [energy(0.5, { maxVehicleSocPct: 80 })])] });
    expect(estimateSessionCost(below, pickOn(below), facts({ departSocPct }))?.amount).toBeCloseTo(
      10,
    );
  });

  it("bills whole steps on either side of a battery level", () => {
    const step = (price: number, restrictions?: EnergyTariffRestrictions) => ({
      components: [{ type: "energy" as const, price, stepSize: 1000 }],
      ...(restrictions ? { restrictions } : {}),
    });
    const s = site("s", 1, {
      tariffs: [tariff("t", [step(0.5, { maxVehicleSocPct: 80 }), step(1)])],
    });
    // 40 to 54 of 60 kWh: 8 kWh up to 80%, 6 kWh above.
    const cost = estimateSessionCost(
      s,
      pickOn(s),
      facts({ addedKwh: 14, arriveSocPct: (40 / 60) * 100, departSocPct: (54 / 60) * 100 }),
    );
    expect(cost?.amount).toBeCloseTo(10);
  });

  it("charges a flat fee for a battery level only when the charge starts at it", () => {
    const flat = { components: [{ type: "flat" as const, price: 5 }] };
    const s = site("s", 1, {
      tariffs: [tariff("t", [{ ...flat, restrictions: { minVehicleSocPct: 80 } }, energy(0.5)])],
    });
    const cost = (from: number) =>
      estimateSessionCost(s, pickOn(s), facts({ arriveSocPct: from, departSocPct: 90 }))?.amount;
    expect(cost(70)).toBeCloseTo(10);
    expect(cost(80)).toBeCloseTo(15);
  });

  it("uses the time rate when only booked drivers have an energy rate", () => {
    const s = site("s", 1, {
      tariffs: [
        tariff("t", [
          energy(0.1, { booking: "booking" }),
          { components: [{ type: "time", price: 12 }] },
        ]),
      ],
    });
    expect(estimateSessionCost(s, pickOn(s), facts())).toMatchObject({
      amount: 6,
      price: eurPer(12, "h"),
    });
  });

  it("rounds the billed quantity up to the step size", () => {
    const s = site("s", 1, {
      tariffs: [
        tariff("t", [
          {
            components: [
              { type: "energy", price: 1, stepSize: 1000 },
              { type: "time", price: 60, stepSize: 900 },
            ],
          },
        ]),
      ],
    });
    // 20.2 kWh billed as 21; 1000 s billed as 1800 s = 0.5 h
    const cost = estimateSessionCost(s, pickOn(s), facts({ addedKwh: 20.2, chargeSeconds: 1000 }));
    expect(cost?.amount).toBeCloseTo(21 + 30);
  });

  it("splits a session that runs into a time window at the window's edge", () => {
    const s = site("s", 1, {
      tariffs: [tariff("t", [energy(0.2, { startTime: "18:00", endTime: "08:00" }), energy(0.5)])],
    });
    // 17:30 for an hour: half at the day rate, half at the night rate.
    const cost = estimateSessionCost(
      s,
      pickOn(s),
      facts({ arrivalLocal: monday("17:30"), addedKwh: 40, chargeSeconds: 3600 }),
    );
    expect(cost?.amount).toBeCloseTo(20 * 0.5 + 20 * 0.2);
    expect(cost?.price).toEqual({ ...eurPer(0.5, "kWh"), range: [0.2, 0.5] });
  });

  it("reports the hourly rates paid with VAT, excluding other fees and unused tiers", () => {
    const hourly = (price: number, minDurationSec: number) => ({
      components: [{ type: "time" as const, price, vatPct: 20 }],
      restrictions: { minDurationSec },
    });
    const s = site("s", 1, {
      tariffs: [
        tariff(
          "t",
          [
            hourly(30, 3600),
            hourly(15, 600),
            hourly(5, 0),
            { components: [{ type: "flat", price: 2 }] },
          ],
          { priceIncludesVat: false },
        ),
      ],
    });
    const cost = estimateSessionCost(s, pickOn(s), facts({ chargeSeconds: 1800 }));
    expect(cost?.price).toEqual({ ...eurPer(6, "h"), range: [6, 18] });
    expect(cost?.amount).toBeCloseTo(9);
    const short = estimateSessionCost(s, pickOn(s), facts({ chargeSeconds: 600 }));
    expect(short?.price).toEqual(eurPer(6, "h"));
  });

  it("does not cost a tariff that prices only part of the session", () => {
    const s: ChargingSite = {
      ...site("s", 1),
      tariffs: [
        tariff("night-only", [energy(0.2, { startTime: "18:00", endTime: "08:00" })]),
        tariff("all-day", [energy(0.5)]),
      ],
    };
    const cost = estimateSessionCost(
      s,
      pickOn(s),
      facts({ arrivalLocal: monday("17:30"), addedKwh: 40, chargeSeconds: 3600 }),
    );
    expect(cost).toMatchObject({ tariffId: "all-day" });
    expect(cost?.amount).toBeCloseTo(20);
  });

  it("costs a time fee only where its window applies, on top of all-day energy", () => {
    const s = site("s", 1, {
      tariffs: [
        tariff("t", [
          energy(0.4),
          {
            components: [{ type: "time", price: 6 }],
            restrictions: { startTime: "18:00", endTime: "08:00" },
          },
        ]),
      ],
    });
    // 17:30 for an hour: 40 kWh × 0.4, plus the 30 minutes after 18:00 at 6/h.
    const cost = estimateSessionCost(
      s,
      pickOn(s),
      facts({ arrivalLocal: monday("17:30"), addedKwh: 40, chargeSeconds: 3600 }),
    );
    expect(cost).toMatchObject({ tariffId: "t" });
    expect(cost?.amount).toBeCloseTo(16 + 3);
  });

  it("chooses the base price from the elements this session's power can use", () => {
    const s = site("s", 1, {
      tariffs: [
        tariff("t", [
          energy(0.3, { minPowerKw: 50 }),
          { components: [{ type: "time", price: 6 }], restrictions: { maxPowerKw: 50 } },
        ]),
      ],
    });
    // An 11 kW AC session for an hour: DC energy does not apply, AC time covers it.
    const cost = estimateSessionCost(
      s,
      pickOn(s),
      facts({ powerKw: 11, addedKwh: 11, chargeSeconds: 3600 }),
    );
    expect(cost).toMatchObject({ tariffId: "t", price: eurPer(6, "h") });
    expect(cost?.amount).toBeCloseTo(6);
  });

  it("does not cost a time-only tariff that prices only part of the session", () => {
    const s: ChargingSite = {
      ...site("s", 1),
      tariffs: [
        tariff("night-time", [
          { components: [{ type: "time", price: 1 }], restrictions: { startTime: "18:00" } },
        ]),
        tariff("all-day", [energy(0.5)]),
      ],
    };
    const cost = estimateSessionCost(
      s,
      pickOn(s),
      facts({ arrivalLocal: monday("17:30"), addedKwh: 40, chargeSeconds: 3600 }),
    );
    expect(cost).toMatchObject({ tariffId: "all-day" });
  });

  it("does not cost a tariff whose validity ends during the session", () => {
    const s: ChargingSite = {
      ...site("s", 1),
      tariffs: [
        tariff("ending", [energy(0.2, { endDate: "2026-10-06" })]),
        tariff("lasting", [energy(0.5)]),
      ],
    };
    // Monday 23:30 for an hour: the cheap tariff ends at midnight.
    const cost = estimateSessionCost(
      s,
      pickOn(s),
      facts({ arrivalLocal: monday("23:30"), addedKwh: 40, chargeSeconds: 3600 }),
    );
    expect(cost).toMatchObject({ tariffId: "lasting" });
  });

  it("splits a session that runs past midnight into a weekend rate", () => {
    const s = site("s", 1, {
      tariffs: [tariff("t", [energy(0.3, { days: ["SA", "SU"] }), energy(0.6)])],
    });
    // Friday 23:30 for an hour: half on Friday, half on Saturday.
    const cost = estimateSessionCost(
      s,
      pickOn(s),
      facts({
        arrivalLocal: { date: "2026-10-09", time: "23:30", day: "FR" },
        addedKwh: 40,
        chargeSeconds: 3600,
      }),
    );
    expect(cost?.amount).toBeCloseTo(20 * 0.6 + 20 * 0.3);
  });

  it("first 20 kWh at 0.29, then 0.49", () => {
    const s = site("s", 1, {
      tariffs: [tariff("t", [energy(0.29, { maxKwh: 20 }), energy(0.49)])],
    });
    expect(estimateSessionCost(s, pickOn(s), facts({ addedKwh: 40 }))?.amount).toBeCloseTo(
      20 * 0.29 + 20 * 0.49,
    );
    expect(estimateSessionCost(s, pickOn(s), facts({ addedKwh: 10 }))?.amount).toBeCloseTo(
      10 * 0.29,
    );
  });

  it("never bills parking time, the time not charging that a planned stop does not spend", () => {
    const s = site("s", 1, {
      tariffs: [
        tariff("t", [
          {
            components: [
              { type: "energy", price: 0.3 },
              { type: "parking_time", price: 2 },
            ],
          },
          {
            components: [{ type: "parking_time", price: 5 }],
            restrictions: { minDurationSec: 3600 },
          },
        ]),
      ],
    });
    const cost = estimateSessionCost(s, pickOn(s), facts({ addedKwh: 30, chargeSeconds: 5400 }));
    expect(cost?.amount).toBeCloseTo(9);
    expect(cost?.price).toEqual(eurPer(0.3, "kWh"));
    const parkingOnly = site("p", 1, {
      tariffs: [tariff("p", [{ components: [{ type: "parking_time", price: 2 }] }])],
    });
    expect(estimateSessionCost(parkingOnly, pickOn(parkingOnly), facts())).toBeNull();
  });

  it("caps a session at the tariff's max price, grossed up by the main component's VAT", () => {
    const s = site("s", 1, {
      tariffs: [
        tariff(
          "t",
          [
            {
              components: [
                { type: "energy", price: 0.5, vatPct: 20 },
                { type: "flat", price: 0.1, vatPct: 10 },
              ],
            },
          ],
          { priceIncludesVat: false, maxPrice: 10 },
        ),
      ],
    });
    // 40 kWh would be 24.11 gross; the cap is 10 excl. VAT at the energy component's 20 %.
    expect(estimateSessionCost(s, pickOn(s), facts({ addedKwh: 40 }))?.amount).toBeCloseTo(12);
  });

  it("raises a session to the tariff's min price before comparing tariffs", () => {
    const s: ChargingSite = {
      ...site("s", 1),
      tariffs: [tariff("floored", [energy(0.3)], { minPrice: 5 }), tariff("plain", [energy(0.4)])],
    };
    // floored: 2 kWh × 0.3 = 0.6 → 5; plain: 0.8
    const cost = estimateSessionCost(s, pickOn(s), facts({ addedKwh: 2 }));
    expect(cost).toMatchObject({ tariffId: "plain" });
    expect(cost?.amount).toBeCloseTo(0.8);
    const floored = site("s", 1, { tariffs: [tariff("floored", [energy(0.3)], { minPrice: 5 })] });
    expect(
      estimateSessionCost(floored, pickOn(floored), facts({ addedKwh: 2 }))?.amount,
    ).toBeCloseTo(5);
  });

  it("prefers an ad-hoc tariff, and takes a profile or regular one only when none matches", () => {
    const tied: ChargingSite = {
      ...site("s", 1),
      tariffs: [
        tariff("regular", [energy(0.4)], { type: "regular" }),
        tariff("adhoc", [energy(0.4)], { type: "ad_hoc" }),
      ],
    };
    expect(estimateSessionCost(tied, pickOn(tied), facts())?.tariffId).toBe("adhoc");

    const cheaperProfile: ChargingSite = {
      ...site("s", 1),
      tariffs: [
        tariff("cheap", [energy(0.2)], { type: "profile_cheap" }),
        tariff("adhoc", [energy(0.5)], { type: "ad_hoc" }),
      ],
    };
    expect(estimateSessionCost(cheaperProfile, pickOn(cheaperProfile), facts())?.tariffId).toBe(
      "adhoc",
    );

    const weekendAdHoc: ChargingSite = {
      ...site("s", 1),
      tariffs: [
        tariff("cheap", [energy(0.2)], { type: "profile_cheap" }),
        tariff("adhoc", [energy(0.5, { days: ["SA", "SU"] })], { type: "ad_hoc" }),
      ],
    };
    expect(estimateSessionCost(weekendAdHoc, pickOn(weekendAdHoc), facts())?.tariffId).toBe(
      "cheap",
    );
  });

  it("reports the costed tariff's stated type, and none when it states none", () => {
    const weekendAdHoc: ChargingSite = {
      ...site("s", 1),
      tariffs: [
        tariff("cheap", [energy(0.2)], { type: "profile_cheap" }),
        tariff("adhoc", [energy(0.5, { days: ["SA", "SU"] })], { type: "ad_hoc" }),
      ],
    };
    expect(estimateSessionCost(weekendAdHoc, pickOn(weekendAdHoc), facts())?.tariffType).toBe(
      "profile_cheap",
    );
    const adHoc: ChargingSite = {
      ...site("s", 1),
      tariffs: [tariff("adhoc", [energy(0.5)], { type: "ad_hoc" })],
    };
    expect(estimateSessionCost(adHoc, pickOn(adHoc), facts())?.tariffType).toBe("ad_hoc");
    const untyped: ChargingSite = { ...site("s", 1), tariffs: [tariff("t", [energy(0.5)])] };
    expect(estimateSessionCost(untyped, pickOn(untyped), facts())).not.toHaveProperty("tariffType");
  });

  it("does not choose a cheapest rate by comparing bare amounts in different currencies", () => {
    const eur = tariff("euro", [energy(0.5)], { type: "ad_hoc" });
    const yen = tariff("yen", [energy(40)], { type: "ad_hoc", currency: "JPY" });
    const s = site("s", 1, { tariffs: [eur, yen] });
    expect(estimateSessionCost(s, pickOn(s), facts())).toBeNull();
  });

  it("only compares the currencies of tariffs available for this charge", () => {
    const s = site("s", 1, {
      tariffs: [
        tariff("member", [energy(0.1)], { type: "member", currency: "CHF" }),
        tariff("night", [energy(0.2, { startTime: "20:00" })], { currency: "USD" }),
        tariff("day", [energy(0.5)], { type: "ad_hoc" }),
      ],
    });
    expect(estimateSessionCost(s, pickOn(s), facts())).toMatchObject({
      tariffId: "day",
      currency: "EUR",
      amount: 10,
    });
  });

  it("the card's tariff summary is the costed tariff, not the first", () => {
    const base = site("s", 1);
    const s: ChargingSite = {
      ...base,
      evses: [evse("e", { connectors: [connector("e/1", { tariffIds: ["dear", "cheap"] })] })],
      tariffs: [
        tariff("dear", [energy(0.79)]),
        tariff("cheap", [energy(0.39)]),
        tariff("ac", [energy(0.1)]),
      ],
    };
    const cost = estimateSessionCost(s, pickOn(s), facts());
    expect(cost).toMatchObject({ tariffId: "cheap", price: eurPer(0.39, "kWh") });
    expect(cost?.amount).toBeCloseTo(7.8);
  });

  it("uses the site-wide tariffs when the connector names none", () => {
    const s: ChargingSite = {
      ...site("s", 1),
      evses: [
        evse("e", { connectors: [connector("e/1")] }),
        evse("ac", {
          connectors: [
            connector("ac/1", {
              standard: "IEC_62196_T2",
              current: "ac",
              maxPowerKw: 11,
              tariffIds: ["ac"],
            }),
          ],
        }),
      ],
      tariffs: [tariff("ac", [energy(0.1)]), tariff("site", [energy(0.45)])],
    };
    expect(estimateSessionCost(s, pickOn(s), facts())?.tariffId).toBe("site");
  });

  it("is null without a tariff or without a costed component", () => {
    expect(estimateSessionCost(site("s", 1), pickOn(site("s", 1)), facts())).toBeNull();
    const idleOnly = site("s", 1, {
      tariffs: [tariff("t", [{ components: [{ type: "idle", price: 10 }] }])],
    });
    expect(estimateSessionCost(idleOnly, pickOn(idleOnly), facts())).toBeNull();
  });
});

describe("parity and edge cases for planner optimizations", () => {
  it("handles DST spring-forward and fall-back transitions with exact split prices across cached zones", async () => {
    // 2026-03-29 01:00 UTC: Europe/Berlin jumps 02:00 CET -> 03:00 CEST.
    // Driving ~240 km of the 500 km route at 100 km/h takes ~8640s (2h 24m), so starting at
    // 22:26 UTC arrives ~600s before the 01:00 UTC transition (inside the first search window
    // around 246 km, so firstM === alongM). Two sites at km 240 share the cached zone.
    const springTariff = tariff("spring", [
      energy(0.2, { startTime: "00:00", endTime: "03:00" }),
      energy(0.6, { startTime: "03:00", endTime: "24:00" }),
    ]);
    const springStart = Date.parse("2026-03-28T22:26:00Z");
    const springTransitionMs = Date.parse("2026-03-29T01:00:00Z");
    const springS1 = site("spring-a", lngAt(240), {
      timeZone: "Europe/Berlin",
      tariffs: [springTariff],
    });
    const springS2 = site("spring-b", lngAt(240), {
      timeZone: "Europe/Berlin",
      tariffs: [springTariff],
    });
    let springFrom: LngLat | undefined;
    const springRoad = onRoad([springS1, springS2]);
    const springPlan = await planCharges(
      { ...trip(500, 80), nowMs: springStart, tripStartMs: springStart },
      {
        ...springRoad,
        requestMatrix: async (from, to) => {
          springFrom ??= from[0];
          return springRoad.requestMatrix(from, to);
        },
      },
    );
    expect(springPlan.stops).toHaveLength(1);
    const springStop = springPlan.stops[0];
    expect(springStop?.estimatedCost?.tariffId).toBe("spring");
    expect(springStop?.chargeSeconds).toBeGreaterThan(600);
    expect(springFrom).toBeDefined();
    if (springStop && springFrom) {
      // Exact arrival time: fromM = alongM - 5 km, plus any positive approach detour.
      const fromKm = springFrom[0] * KM_PER_DEG;
      const alongKm = fromKm + 5;
      const arrivalSec = Math.max(alongKm * 36, fromKm * 36 + (240 - fromKm) * 36);
      const preSeconds = (springTransitionMs - springStart) / 1000 - arrivalSec;
      expect(preSeconds).toBeGreaterThan(590);
      expect(preSeconds).toBeLessThan(610);
      const preShare = preSeconds / springStop.chargeSeconds;
      const expectedSpring = springStop.addedKwh * (preShare * 0.2 + (1 - preShare) * 0.6);
      expect(springStop.estimatedCost?.amount).toBeCloseTo(expectedSpring, 4);
    }

    // 2026-10-25 01:00 UTC: Europe/Berlin falls back 03:00 CEST -> 02:00 CET.
    // Starting at 22:26 UTC arrives ~600s before 01:00 UTC (02:50 CEST), charging ~600s
    // at 0.60 (02:50 to 03:00) and then falling back into 02:00 to 02:30 at 0.20.
    const fallTariff = tariff("fall", [
      energy(0.2, { startTime: "00:00", endTime: "02:30" }),
      energy(0.6, { startTime: "02:30", endTime: "24:00" }),
    ]);
    const fallStart = Date.parse("2026-10-24T22:26:00Z");
    const fallTransitionMs = Date.parse("2026-10-25T01:00:00Z");
    const fallS1 = site("fall-a", lngAt(240), {
      timeZone: "Europe/Berlin",
      tariffs: [fallTariff],
    });
    const fallS2 = site("fall-b", lngAt(240), {
      timeZone: "Europe/Berlin",
      tariffs: [fallTariff],
    });
    let fallFrom: LngLat | undefined;
    const fallRoad = onRoad([fallS1, fallS2]);
    const fallPlan = await planCharges(
      { ...trip(500, 80), nowMs: fallStart, tripStartMs: fallStart },
      {
        ...fallRoad,
        requestMatrix: async (from, to) => {
          fallFrom ??= from[0];
          return fallRoad.requestMatrix(from, to);
        },
      },
    );
    expect(fallPlan.stops).toHaveLength(1);
    const fallStop = fallPlan.stops[0];
    expect(fallStop?.estimatedCost?.tariffId).toBe("fall");
    expect(fallStop?.chargeSeconds).toBeGreaterThan(600);
    expect(fallStop?.chargeSeconds).toBeLessThan(2400);
    expect(fallFrom).toBeDefined();
    if (fallStop && fallFrom) {
      const fromKm = fallFrom[0] * KM_PER_DEG;
      const alongKm = fromKm + 5;
      const arrivalSec = Math.max(alongKm * 36, fromKm * 36 + (240 - fromKm) * 36);
      const preSeconds = (fallTransitionMs - fallStart) / 1000 - arrivalSec;
      expect(preSeconds).toBeGreaterThan(590);
      expect(preSeconds).toBeLessThan(610);
      const preShare = preSeconds / fallStop.chargeSeconds;
      const expectedFall = fallStop.addedKwh * (preShare * 0.6 + (1 - preShare) * 0.2);
      expect(fallStop.estimatedCost?.amount).toBeCloseTo(expectedFall, 4);
    }
  });

  it("preserves exact share accumulation order for mixed-VAT minimum prices across cuts", () => {
    const mixedVatMin = tariff(
      "mixed-vat-min",
      [
        {
          components: [
            { type: "energy", price: 1, vatPct: 0 },
            { type: "flat", price: 0.8, vatPct: 25 },
          ],
        },
      ],
      { priceIncludesVat: false, minPrice: 4 },
    );
    const s = site("vat-min", 1, { tariffs: [mixedVatMin] });
    const pick = pickEvses(s, vehicle)[0];
    expect(pick).toBeDefined();
    if (!pick) return;

    // 600s session starting 23:56 splits at midnight (share 0.4). Left-associative
    // (0.4 + 1) - 0.4 = 0.9999999999999999 < 1, making the 25% VAT flat fee (1.0)
    // the largest component so the EUR 4 ex-VAT minimum grosses up to EUR 5.
    const midnightCost = estimateSessionCost(s, pick, {
      powerKw: 6,
      arrivalLocal: { date: "2026-10-05", time: "23:56", day: "MO", second: 0 },
      addedKwh: 1,
      chargeSeconds: 600,
      arriveSocPct: 20,
      departSocPct: 60,
    });
    expect(midnightCost?.amount).toBe(5);

    // An ineligible element with a clock boundary at share 0.4 must also preserve its cut.
    const withIneligibleCut = tariff(
      "ineligible-cut",
      [
        ...mixedVatMin.elements,
        {
          components: [{ type: "energy", price: 9, vatPct: 0 }],
          restrictions: { minPowerKw: 500, startTime: "12:04", endTime: "12:10" },
        },
      ],
      { priceIncludesVat: false, minPrice: 4 },
    );
    const s2 = site("vat-min-ineligible", 1, { tariffs: [withIneligibleCut] });
    const pick2 = pickEvses(s2, vehicle)[0];
    expect(pick2).toBeDefined();
    if (!pick2) return;
    const ineligibleCutCost = estimateSessionCost(s2, pick2, {
      powerKw: 6,
      arrivalLocal: { date: "2026-10-05", time: "12:00", day: "MO", second: 0 },
      addedKwh: 1,
      chargeSeconds: 600,
      arriveSocPct: 20,
      departSocPct: 60,
    });
    expect(ineligibleCutCost?.amount).toBe(5);
  });

  it("prices midnight-crossing and tiered tariffs with VAT and caps accurately", () => {
    const nightTariff = tariff(
      "night-and-day",
      [
        {
          components: [
            { type: "energy", price: 0.3, vatPct: 20, stepSize: 100 },
            { type: "flat", price: 1.0, vatPct: 20 },
          ],
          restrictions: { startTime: "22:00", endTime: "06:00", days: ["MO"] },
        },
        {
          components: [
            { type: "energy", price: 0.6, vatPct: 20, stepSize: 100 },
            { type: "flat", price: 1.0, vatPct: 20 },
          ],
          restrictions: { startTime: "06:00", endTime: "22:00" },
        },
      ],
      { priceIncludesVat: false, minPrice: 2, maxPrice: 15 },
    );
    const s = site("midnight", 1, { tariffs: [nightTariff] });
    const pick = pickEvses(s, vehicle)[0];
    expect(pick).toBeDefined();
    if (!pick) return;
    // Arrive Monday 23:30, charge 60 min (half before midnight, half after midnight on Tuesday
    // still inside the Monday 22:00-06:00 overnight window).
    const cost = estimateSessionCost(s, pick, {
      powerKw: 150,
      arrivalLocal: { date: "2026-10-05", time: "23:30", day: "MO", second: 0 },
      addedKwh: 20,
      chargeSeconds: 3600,
      arriveSocPct: 20,
      departSocPct: 60,
    });
    expect(cost).not.toBeNull();
    // 20 kWh * 0.30 * 1.2 + 1.0 * 1.2 = 7.2 + 1.2 = 8.4
    expect(cost?.amount).toBeCloseTo(8.4, 6);
    expect(cost?.price).toEqual(eurPer(0.36, "kWh"));
  });

  it("finds the exact closest route point across the antimeridian matching a linear scan", async () => {
    // Route crossing from 179.4 east across 180/-180 to -179.4 at lat 0 (~133.4 km).
    const pts: LngLat[] = Array.from({ length: 121 }, (_, i) => {
      const raw = 179.4 + i * 0.01;
      const lng = raw > 180 ? raw - 360 : raw;
      return [lng, 0];
    });
    const antiRoute = {
      distance: 133_400,
      duration: 4_800,
      geometry: pts,
      legs: [],
      steps: [],
      mode: "driving" as const,
    };
    // Both sites are reachable within reserve; eastOfLine is right on the east side
    // of the antimeridian (-179.95, 0.002) while westOfLine is at (179.95, 0.005).
    const westOfLine = site("west", 179.95, { coordinates: [179.95, 0.005] });
    const eastOfLine = site("east", -179.95, { coordinates: [-179.95, 0.002] });

    // Reference linear scan over 100 m sampled route points (exact match to planner).
    const linearClosest = (target: LngLat): { alongM: number; lng: number } => {
      const totalM = 1.2 * 111_194.92664455873;
      const stepM = 100;
      const lngScale = Math.cos((target[1] * Math.PI) / 180);
      let bestAlong = 0;
      let bestLng = 179.4;
      let least = Number.POSITIVE_INFINITY;
      for (let along = 0; along <= totalM; along += stepM) {
        const raw = 179.4 + (along / totalM) * 1.2;
        const pLng = raw > 180 ? raw - 360 : raw;
        const delta = Math.abs(pLng - target[0]);
        const apart = (Math.min(delta, 360 - delta) * lngScale) ** 2 + target[1] ** 2;
        if (apart < least) {
          least = apart;
          bestAlong = along;
          bestLng = pLng;
        }
      }
      return { alongM: bestAlong, lng: bestLng };
    };

    // Use socStartKwh=25 so centreM (~82 km) is past both sites, letting firstM equal
    // the exact linear-scan nearest point of the earlier candidate.
    const westOriginCalls: LngLat[] = [];
    const planBoth = await planCharges(
      {
        ...baseInput,
        route: antiRoute,
        socStartKwh: 25,
        socArrivalMinKwh: 6,
        socTargetKwh: 48,
      },
      {
        requestCorridorChargers: async () => [westOfLine, eastOfLine],
        requestMatrix: async (sources, targets) => {
          if (sources[0]) westOriginCalls.push(sources[0]);
          return sources.map(() => targets.map(() => ({ seconds: 60, km: 1 })));
        },
        isOpenThroughout: async () => true,
      },
    );
    expect(planBoth.stops).toHaveLength(1);
    expect(planBoth.stops[0]?.site.id).toBe("west");
    const westClosest = linearClosest(westOfLine.coordinates);
    expect(westClosest.lng).toBeCloseTo(179.95, 3);
    const expectedWestFromLng = 179.95 - 5_000 / 111_194.92664455873;
    expect(westOriginCalls[0]?.[0]).toBeCloseTo(expectedWestFromLng, 3);
    expect(westOriginCalls[0]?.[1]).toBe(0);

    // Also verify a site on the negative-longitude side of the antimeridian (-179.95)
    // selects the exact linear-scan nearest point across the 180/-180 seam.
    const eastOriginCalls: LngLat[] = [];
    const planEast = await planCharges(
      {
        ...baseInput,
        route: antiRoute,
        socStartKwh: 25,
        socArrivalMinKwh: 6,
        socTargetKwh: 48,
      },
      {
        requestCorridorChargers: async () => [eastOfLine],
        requestMatrix: async (sources, targets) => {
          if (sources[0]) eastOriginCalls.push(sources[0]);
          return sources.map(() => targets.map(() => ({ seconds: 60, km: 1 })));
        },
        isOpenThroughout: async () => true,
      },
    );
    expect(planEast.stops).toHaveLength(1);
    expect(planEast.stops[0]?.site.id).toBe("east");
    const eastClosest = linearClosest(eastOfLine.coordinates);
    expect(eastClosest.lng).toBeCloseTo(-179.95, 3);
    const expectedEastFromRaw = 180.05 - 5_000 / 111_194.92664455873;
    const expectedEastFromLng =
      expectedEastFromRaw > 180 ? expectedEastFromRaw - 360 : expectedEastFromRaw;
    expect(eastOriginCalls[0]?.[0]).toBeCloseTo(expectedEastFromLng, 3);
    expect(eastOriginCalls[0]?.[1]).toBe(0);
  });

  it("keeps power-tie availability selection and customer-only fallbacks exact", () => {
    const tied = site("tied", 1, {
      evses: [
        evse("busy-fast", {
          status: "charging",
          statusAt: new Date(NOW - 30_000).toISOString(),
          connectors: [connector("busy-fast/1", { maxPowerKw: 150 })],
        }),
        evse("free-fast", {
          status: "available",
          statusAt: new Date(NOW - 30_000).toISOString(),
          connectors: [connector("free-fast/1", { maxPowerKw: 150 })],
        }),
        evse("cust-busy", {
          status: "charging",
          statusAt: new Date(NOW - 30_000).toISOString(),
          parkingRestrictions: ["customers"],
          connectors: [connector("cust-busy/1", { maxPowerKw: 300 })],
        }),
        evse("cust-free", {
          status: "available",
          statusAt: new Date(NOW - 30_000).toISOString(),
          parkingRestrictions: ["customers"],
          connectors: [connector("cust-free/1", { maxPowerKw: 300 })],
        }),
      ],
    });
    const picks = pickEvses(tied, vehicle);
    expect(picks.map((p) => p.evse.key)).toEqual(["free-fast", "cust-free"]);
  });

  it("handles chargesInTime boundary near the 7-day full-charge limit", async () => {
    const { unitFullChargeSeconds } = await import("./charging.js");
    const thresholdKw =
      unitFullChargeSeconds(vehicle.batteryKwh, vehicle.vehicleTaperSocPct) / (7 * 24 * 3600);
    // Test right inside the +/-1e-6 fallback band around the exact 7-day threshold.
    const justFastEnough = site("fast-enough", 1, {
      evses: [
        evse("e1", { connectors: [connector("e1/1", { maxPowerKw: thresholdKw * (1 + 5e-7) })] }),
      ],
    });
    const justTooSlow = site("too-slow", 1, {
      evses: [
        evse("e2", { connectors: [connector("e2/1", { maxPowerKw: thresholdKw * (1 - 5e-7) })] }),
      ],
    });
    expect(pickEvses(justFastEnough, vehicle)).toHaveLength(1);
    expect(pickEvses(justTooSlow, vehicle)).toHaveLength(0);
  });
});
