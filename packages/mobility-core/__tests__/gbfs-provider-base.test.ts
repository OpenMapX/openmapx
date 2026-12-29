import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/gbfs-client.js", () => ({
  fetchGbfsSystem: vi.fn(),
}));

import type { CacheClient } from "../src/cache.js";
import { createGbfsCatalogClient, type GbfsCatalogClient } from "../src/gbfs-catalog.js";
import { fetchGbfsSystem } from "../src/gbfs-client.js";
import {
  bboxOverlapsSwitzerland,
  fetchGbfsData,
  fetchSwissSharedMobilityData,
  fetchSwissSharedMobilityDataForBbox,
} from "../src/gbfs-provider-base.js";
import type { MobilityHttpTransport } from "../src/json-transport.js";
import type { GbfsPricingPlan, GbfsVehicleType } from "../src/types/shared-mobility.js";

const transport: MobilityHttpTransport = {
  userAgent: "OpenMapX/test",
  async fetchJson<T>(): Promise<T> {
    throw new Error("Unexpected JSON request");
  },
  async fetchText(): Promise<string> {
    throw new Error("Unexpected text request");
  },
  hostMatchesAllowlist: () => false,
  privateFeedHostAllowlist: () => [],
};

const cache: CacheClient = {
  get: async () => null,
  set: async () => undefined,
  del: async () => undefined,
  withCache: async (_key, _ttl, load) => load(new AbortController().signal),
};
const reverseGeocodeCity = vi.fn();
let catalog: GbfsCatalogClient;

function dependencies() {
  return {
    cache,
    catalog,
    nominatim: { reverseGeocodeCity, clearCache: () => undefined },
    transport,
  };
}

beforeEach(() => {
  catalog = createGbfsCatalogClient({ cache, transport });
  vi.spyOn(catalog, "loadCatalog");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("fetchGbfsData", () => {
  it("sends ET-Client-Name when probing Entur GBFS systems", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.mocked(catalog.loadCatalog).mockResolvedValue([
      {
        countryCode: "NO",
        name: "Voi Oslo",
        location: "Oslo",
        systemId: "voioslo",
        url: "https://api.entur.io/mobility/v2/gbfs/v3/voioslo/gbfs",
        autoDiscoveryUrl: "https://api.entur.io/mobility/v2/gbfs/v3/voioslo/gbfs",
      },
    ]);
    vi.mocked(reverseGeocodeCity).mockResolvedValue("Oslo");
    vi.mocked(fetchGbfsSystem).mockResolvedValue({
      systemInfo: {
        systemId: "voioslo",
        name: "VOI",
        operator: "VOI Technology Norway AS",
        timezone: "Europe/Oslo",
      },
      stations: [],
      stationStatuses: new Map(),
      vehicles: [],
      vehicleTypes: new Map(),
      pricingPlans: new Map(),
    });

    const result = await fetchGbfsData(
      { south: 59.9, west: 10.7, north: 59.95, east: 10.8 },
      new Set(["scooter_standing"]),
      dependencies(),
      "other",
    );

    expect(result).toEqual({ stations: [], vehicles: [] });
    expect(fetchGbfsSystem).toHaveBeenCalledWith(
      "https://api.entur.io/mobility/v2/gbfs/v3/voioslo/gbfs",
      { "ET-Client-Name": "openmapx-server" },
      { transport },
    );
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("probes beyond the first relevance slice and fetches systems with bbox coverage", async () => {
    const entries = Array.from({ length: 25 }, (_, index) => ({
      countryCode: "DE",
      name: `Distant system ${index}`,
      location: "Germany",
      systemId: `distant-${index}`,
      url: `https://example.com/distant-${index}`,
      autoDiscoveryUrl: `https://example.com/distant-${index}/gbfs.json`,
    }));
    entries.push({
      countryCode: "DE",
      name: "Late Local Bikes",
      location: "Germany",
      systemId: "late-local",
      url: "https://example.com/late-local",
      autoDiscoveryUrl: "https://example.com/late-local/gbfs.json",
    });

    vi.mocked(catalog.loadCatalog).mockResolvedValue(entries);
    vi.mocked(reverseGeocodeCity).mockResolvedValue(null);
    vi.mocked(fetchGbfsSystem).mockImplementation(async (url) => {
      const isLocal = String(url).includes("late-local");
      const lat = isLocal ? 52.5 : 40;
      const lon = isLocal ? 13.4 : 4;
      return {
        systemInfo: {
          systemId: isLocal ? "late-local" : "distant",
          name: isLocal ? "Late Local Bikes" : "Distant",
          timezone: "Europe/Berlin",
        },
        stations: [
          {
            stationId: "station-1",
            name: isLocal ? "Late Local Station" : "Distant Station",
            lat,
            lon,
          },
        ],
        stationStatuses: new Map([
          [
            "station-1",
            {
              stationId: "station-1",
              isInstalled: true,
              isRenting: true,
              isReturning: true,
              numBikesAvailable: 3,
            },
          ],
        ]),
        vehicles: [],
        vehicleTypes: new Map(),
        pricingPlans: new Map(),
      };
    });

    const result = await fetchGbfsData(
      { south: 52.4, west: 13.3, north: 52.6, east: 13.5 },
      new Set(["bicycle"]),
      dependencies(),
    );

    expect(result.stations).toHaveLength(1);
    expect(result.stations[0]).toMatchObject({
      id: "gbfs/late-local/station-1",
      name: "Late Local Station",
    });
    expect(fetchGbfsSystem).toHaveBeenCalledWith(
      "https://example.com/late-local/gbfs.json",
      undefined,
      { transport },
    );
    const lateLocalCalls = vi
      .mocked(fetchGbfsSystem)
      .mock.calls.filter(([url]) => String(url).includes("late-local"));
    expect(lateLocalCalls).toHaveLength(1);
  });

  it("caps country-level probing for large candidate sets", async () => {
    vi.mocked(fetchGbfsSystem).mockClear();
    const entries = Array.from({ length: 80 }, (_, index) => ({
      countryCode: "US",
      name: `System ${index}`,
      location: "United States",
      systemId: `system-${index}`,
      url: `https://example.com/system-${index}`,
      autoDiscoveryUrl: `https://example.com/system-${index}/gbfs.json`,
    }));

    vi.mocked(catalog.loadCatalog).mockResolvedValue(entries);
    vi.mocked(reverseGeocodeCity).mockResolvedValue(null);
    vi.mocked(fetchGbfsSystem).mockResolvedValue({
      systemInfo: {
        systemId: "distant",
        name: "Distant",
        timezone: "America/New_York",
      },
      stations: [
        {
          stationId: "station-1",
          name: "Distant Station",
          lat: 40,
          lon: -75,
        },
      ],
      stationStatuses: new Map(),
      vehicles: [],
      vehicleTypes: new Map(),
      pricingPlans: new Map(),
    });

    const search = () =>
      fetchGbfsData(
        { south: 34.0, west: -118.5, north: 34.2, east: -118.1 },
        new Set(["bicycle"]),
        dependencies(),
      );

    expect(await search()).toEqual({ stations: [], vehicles: [] });
    expect(fetchGbfsSystem).toHaveBeenCalledTimes(64);

    // The next searches go on with the systems that were left out, then ask none again.
    await search();
    expect(fetchGbfsSystem).toHaveBeenCalledTimes(80);
    await search();
    expect(fetchGbfsSystem).toHaveBeenCalledTimes(80);
  });
});

describe("fetchSwissSharedMobilityData", () => {
  it.each(["status", "information"])(
    "ignores an empty vehicle type ID in station %s",
    async (feed) => {
      vi.mocked(fetchGbfsSystem).mockResolvedValue({
        systemInfo: { systemId: "sharedmobility.ch", name: "Bikes", timezone: "Europe/Zurich" },
        stations: [
          {
            stationId: "s1",
            name: "Bahnhof",
            lat: 46.95,
            lon: 7.44,
            vehicleTypesAvailable: feed === "information" ? [""] : undefined,
          },
        ],
        stationStatuses: new Map([
          [
            "s1",
            {
              stationId: "s1",
              numBikesAvailable: 2,
              isInstalled: true,
              isRenting: true,
              isReturning: true,
              vehicleTypesAvailable:
                feed === "status" ? [{ vehicleTypeId: "", count: 2 }] : undefined,
            },
          ],
        ]),
        vehicles: [],
        vehicleTypes: new Map([
          ["", { vehicleTypeId: "", formFactor: "bicycle", propulsionType: "human" }],
        ]),
        pricingPlans: new Map(),
      });

      const result = await fetchSwissSharedMobilityData(
        { south: 46.9, west: 7.3, north: 47.0, east: 7.5 },
        new Set(["bicycle"]),
        dependencies(),
      );

      expect(result.stations).toEqual([]);
    },
  );

  it("probes the official sharedmobility.ch discovery feed directly", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.mocked(fetchGbfsSystem).mockClear();
    vi.mocked(catalog.loadCatalog).mockClear();
    vi.mocked(fetchGbfsSystem).mockResolvedValue({
      systemInfo: {
        systemId: "sharedmobility.ch",
        name: "sharedmobility.ch",
        operator: "sharedmobility.ch",
        timezone: "Europe/Zurich",
      },
      stations: [],
      stationStatuses: new Map(),
      vehicles: [],
      vehicleTypes: new Map(),
      pricingPlans: new Map(),
    });

    const result = await fetchSwissSharedMobilityData(
      { south: 46.9, west: 7.3, north: 47.0, east: 7.5 },
      new Set(["bicycle"]),
      dependencies(),
    );

    expect(result).toEqual({ stations: [], vehicles: [] });
    expect(fetchGbfsSystem).toHaveBeenCalledWith("https://sharedmobility.ch/gbfs.json", undefined, {
      transport,
    });
    expect(catalog.loadCatalog).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("returns empty data without request-path logging when discovery fails", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.mocked(fetchGbfsSystem).mockClear();
    vi.mocked(fetchGbfsSystem).mockResolvedValue(null);

    const result = await fetchSwissSharedMobilityData(
      { south: 46.9, west: 7.3, north: 47.0, east: 7.5 },
      new Set(["bicycle"]),
      dependencies(),
    );

    expect(result).toEqual({ stations: [], vehicles: [] });
    expect(fetchGbfsSystem).toHaveBeenCalledWith("https://sharedmobility.ch/gbfs.json", undefined, {
      transport,
    });
    expect(logSpy).not.toHaveBeenCalled();
  });
});

describe("GBFS station pricing summary", () => {
  const bbox = { south: 46.9, west: 7.3, north: 47.0, east: 7.5 };

  function mockStationWithPlans(bike: GbfsVehicleType, plans: GbfsPricingPlan[], name = "Bikes") {
    vi.mocked(fetchGbfsSystem).mockResolvedValue({
      systemInfo: { systemId: "sharedmobility.ch", name, timezone: "Europe/Zurich" },
      stations: [{ stationId: "s1", name: "Bahnhof", lat: 46.95, lon: 7.44 }],
      stationStatuses: new Map([
        [
          "s1",
          {
            stationId: "s1",
            numBikesAvailable: 2,
            isInstalled: true,
            isRenting: true,
            isReturning: true,
            vehicleTypesAvailable: [{ vehicleTypeId: "bike", count: 2 }],
          },
        ],
      ]),
      vehicles: [],
      vehicleTypes: new Map([["bike", bike]]),
      pricingPlans: new Map(plans.map((plan) => [plan.planId, plan])),
    });
  }

  it("capitalises an operator name without breaking its accented letters", async () => {
    mockStationWithPlans(
      { vehicleTypeId: "bike", formFactor: "bicycle", propulsionType: "human" },
      [],
      "vélo'v métropole",
    );

    const result = await fetchSwissSharedMobilityData(bbox, new Set(["bicycle"]), dependencies());

    expect(result.stations[0]?.operator).toBe("Vélo'v Métropole");
  });

  it.each([
    ["EUR", "3.00 € + 0.25 €/km + 30.00 €/h"],
    ["CHF", "3.00 CHF + 0.25 CHF/km + 30.00 CHF/h"],
    ["GBP", "3.00 GBP + 0.25 GBP/km + 30.00 GBP/h"],
    ["sek", "3.00 SEK + 0.25 SEK/km + 30.00 SEK/h"],
    ["", "3.00 € + 0.25 €/km + 30.00 €/h"],
    [undefined as unknown as string, "3.00 € + 0.25 €/km + 30.00 €/h"],
    ["€", "3.00 € + 0.25 €/km + 30.00 €/h"],
  ])("writes plan currency %j as %j", async (currency, expected) => {
    mockStationWithPlans(
      {
        vehicleTypeId: "bike",
        formFactor: "bicycle",
        propulsionType: "human",
        defaultPricingPlanId: "plan",
      },
      [
        {
          planId: "plan",
          name: "Standard",
          currency,
          price: 3,
          isTaxable: false,
          perKmPricing: [{ start: 0, rate: 0.25, interval: 1 }],
          perMinPricing: [{ start: 0, rate: 0.5, interval: 1 }],
        },
      ],
    );

    const result = await fetchSwissSharedMobilityData(bbox, new Set(["bicycle"]), dependencies());

    expect(result.stations[0]?.pricingSummary).toBe(expected);
  });

  it("shows the default plan, not a cheaper one the rider would have to buy into", async () => {
    mockStationWithPlans(
      {
        vehicleTypeId: "bike",
        formFactor: "bicycle",
        propulsionType: "human",
        defaultPricingPlanId: "plan",
        pricingPlanIds: ["member"],
      },
      [
        {
          planId: "plan",
          name: "Pay per ride",
          currency: "EUR",
          price: 1,
          isTaxable: false,
          perMinPricing: [{ start: 0, rate: 0.25, interval: 1 }],
        },
        {
          planId: "member",
          name: "Member",
          currency: "EUR",
          price: 0.5,
          isTaxable: false,
          perMinPricing: [{ start: 0, rate: 0.05, interval: 1 }],
        },
      ],
    );

    const result = await fetchSwissSharedMobilityData(bbox, new Set(["bicycle"]), dependencies());

    expect(result.stations[0]?.pricingSummary).toBe("1.00 € + 15.00 €/h");
    expect(result.stations[0]?.pricingDetails?.map((plan) => plan.name)).toEqual([
      "Pay per ride",
      "Member",
    ]);
  });

  it("keeps the cheapest amount's own plan currency on a mixed-currency station", async () => {
    mockStationWithPlans(
      {
        vehicleTypeId: "bike",
        formFactor: "bicycle",
        propulsionType: "human",
        pricingPlanIds: ["plan", "plan2"],
      },
      [
        { planId: "plan", name: "Euro", currency: "EUR", price: 3, isTaxable: false },
        { planId: "plan2", name: "Franc", currency: "CHF", price: 2, isTaxable: false },
      ],
    );

    const result = await fetchSwissSharedMobilityData(bbox, new Set(["bicycle"]), dependencies());

    expect(result.stations[0]?.pricingSummary).toBe("2.00 CHF");
  });
});

describe("fetchSwissSharedMobilityDataForBbox", () => {
  it("keeps the Switzerland coverage decision in the shared GBFS layer", async () => {
    vi.mocked(fetchGbfsSystem).mockClear();

    const result = await fetchSwissSharedMobilityDataForBbox(
      { south: 48.0, west: 11.0, north: 49.0, east: 12.0 },
      new Set(["bicycle"]),
      dependencies(),
    );

    expect(result).toEqual({ stations: [], vehicles: [] });
    expect(bboxOverlapsSwitzerland({ south: 48.0, west: 11.0, north: 49.0, east: 12.0 })).toBe(
      false,
    );
    expect(fetchGbfsSystem).not.toHaveBeenCalled();
  });
});

it("captures explicit GBFS owner receipts before parsed-system caching and preserves them across bbox/metadata changes", async () => {
  const values = new Map<string, unknown>();
  const shared: CacheClient = {
    ...cache,
    get: async <T>(key: string) => (values.get(key) as T) ?? null,
    set: async (key, value) => {
      values.set(key, structuredClone(value));
    },
  };
  const entry = {
    systemId: "native-network",
    name: "Bikes",
    countryCode: "DE",
    location: "Germany",
    url: "https://example.com",
    autoDiscoveryUrl: "https://example.com/gbfs",
  };
  vi.mocked(catalog.loadCatalog).mockResolvedValue([entry]);
  vi.spyOn(catalog, "probeSystem").mockResolvedValue({
    bbox: { west: 10, south: 50, east: 11, north: 51 },
    vehicleTypes: new Set(["bicycle"]),
    systemData: {
      systemInfo: { systemId: "native-network", name: "Bikes", timezone: "Europe/Berlin" },
      stations: [],
      stationStatuses: new Map(),
      vehicles: [
        {
          bikeId: "one",
          lat: 50.5,
          lon: 10.5,
          isReserved: false,
          isDisabled: false,
          rentalUris: { web: "https://example.com/one" },
        },
      ],
      vehicleTypes: new Map(),
      pricingPlans: new Map(),
    },
  });
  const receipt = { sourceId: "gbfs", name: "GBFS", attributionText: "Original GBFS notice" };
  const options = { ...dependencies(), cache: shared, resolveContributors: () => [receipt] };
  const first = await fetchGbfsData(
    { west: 10, south: 50, east: 11, north: 51 },
    new Set(["bicycle"]),
    options,
  );
  expect(first.vehicles[0]?.sources).toEqual(["gbfs/native-network"]);
  expect(first.vehicles[0]?.contributors).toEqual([receipt]);
  expect(first.vehicles[0]?.rentalUris).toEqual({ web: "https://example.com/one" });
  expect([...values.values()]).toContainEqual(
    expect.objectContaining({ vehicles: [expect.objectContaining({ contributors: [receipt] })] }),
  );
  const second = await fetchGbfsData(
    { west: 10.2, south: 50.2, east: 10.8, north: 50.8 },
    new Set(["bicycle"]),
    {
      ...options,
      resolveContributors: () => [{ ...receipt, attributionText: "New registry notice" }],
    },
  );
  expect(second.vehicles[0]?.contributors).toEqual([receipt]);
});

/** Models the host fence: a writer captured before a clear stores nothing after it. */
function fencedCache() {
  const values = new Map<string, unknown>();
  let epoch = 0;
  const fenced: CacheClient = {
    ...cache,
    get: async <T>(key: string) => (values.get(key) as T) ?? null,
    set: async (key, value) => {
      values.set(key, structuredClone(value));
    },
    captureWriter: async () => {
      const captured = epoch;
      return {
        set: async (key, value) => {
          if (captured === epoch) values.set(key, structuredClone(value));
        },
      };
    },
  };
  const clear = () => {
    values.clear();
    epoch += 1;
  };
  return { fenced, values, clear };
}

function gate() {
  let release!: () => void;
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  const pass = async () => {
    enter();
    await opened;
  };
  return { entered, release, pass };
}

const systemData = (systemId: string) => ({
  systemInfo: { systemId, name: "Bikes", timezone: "Europe/Berlin" },
  stations: [],
  stationStatuses: new Map(),
  vehicles: [{ bikeId: "one", lat: 50.5, lon: 10.5, isReserved: false, isDisabled: false }],
  vehicleTypes: new Map(),
  pricingPlans: new Map(),
});

describe("system data fetched across an admin cache clear", () => {
  const bbox = { west: 10, south: 50, east: 11, north: 51 };

  it("stays out of the cache when the clear lands during the probe", async () => {
    const { fenced, values, clear } = fencedCache();
    const probe = gate();
    vi.mocked(catalog.loadCatalog).mockResolvedValue([
      {
        systemId: "probed-network",
        name: "Bikes",
        countryCode: "DE",
        location: "Germany",
        url: "https://example.com",
        autoDiscoveryUrl: "https://example.com/gbfs",
      },
    ]);
    vi.spyOn(catalog, "probeSystem").mockImplementation(async () => {
      await probe.pass();
      return {
        bbox,
        vehicleTypes: new Set(["bicycle"] as const),
        systemData: systemData("probed-network"),
      };
    });

    const loading = fetchGbfsData(bbox, new Set(["bicycle"]), { ...dependencies(), cache: fenced });
    await probe.entered;
    clear();
    probe.release();

    expect((await loading).vehicles).toHaveLength(1);
    expect(values.size).toBe(0);
  });

  it("stays out of the cache when the clear lands during the Swiss discovery fetch", async () => {
    const { fenced, values, clear } = fencedCache();
    const fetch = gate();
    vi.mocked(fetchGbfsSystem).mockImplementation(async () => {
      await fetch.pass();
      return systemData("sharedmobility.ch");
    });

    const loading = fetchSwissSharedMobilityData(bbox, new Set(["bicycle"]), {
      ...dependencies(),
      cache: fenced,
    });
    await fetch.entered;
    clear();
    fetch.release();

    expect((await loading).vehicles).toHaveLength(1);
    expect(values.size).toBe(0);
  });
});

describe("GBFS system mapping contributor hoisting and parity", () => {
  const bbox = { west: 10, south: 50, east: 11, north: 51 };

  it("resolves GBFS contributors once per system, preserves duplicate type count parity, and isolates sibling arrays", async () => {
    const resolveContributors = vi.fn(() => [
      { sourceId: "gbfs", name: "GBFS", attributionText: "GBFS feed" },
    ]);
    vi.mocked(catalog.loadCatalog).mockResolvedValue([
      {
        systemId: "multi-system",
        name: "Multi Bikes",
        countryCode: "DE",
        location: "Germany",
        url: "https://example.com",
        autoDiscoveryUrl: "https://example.com/gbfs.json",
      },
    ]);
    vi.spyOn(catalog, "probeSystem").mockResolvedValue({
      bbox,
      vehicleTypes: new Set(["bicycle"]),
      systemData: {
        systemInfo: { systemId: "multi-system", name: "multi bikes", timezone: "Europe/Berlin" },
        stations: [
          { stationId: "st-1", name: "Station One", lat: 50.5, lon: 10.5, capacity: 10 },
          { stationId: "st-2", name: "Station Two", lat: 50.6, lon: 10.6, capacity: 12 },
        ],
        stationStatuses: new Map([
          [
            "st-1",
            {
              stationId: "st-1",
              isInstalled: true,
              isRenting: true,
              isReturning: true,
              numBikesAvailable: 8,
              numDocksAvailable: 2,
              vehicleTypesAvailable: [
                { vehicleTypeId: "bike", count: 3 },
                { vehicleTypeId: "bike", count: 5 },
              ],
            },
          ],
          [
            "st-2",
            {
              stationId: "st-2",
              isInstalled: true,
              isRenting: true,
              isReturning: true,
              numBikesAvailable: 4,
              numDocksAvailable: 8,
              vehicleTypesAvailable: [{ vehicleTypeId: "bike", count: 4 }],
            },
          ],
        ]),
        vehicles: [
          {
            bikeId: "v-1",
            lat: 50.55,
            lon: 10.55,
            isReserved: false,
            isDisabled: false,
            vehicleTypeId: "bike",
          },
          {
            bikeId: "v-2",
            lat: 50.56,
            lon: 10.56,
            isReserved: false,
            isDisabled: false,
            vehicleTypeId: "bike",
          },
        ],
        vehicleTypes: new Map([
          [
            "bike",
            {
              vehicleTypeId: "bike",
              formFactor: "bicycle",
              propulsionType: "human",
              name: "City Bike",
              defaultPricingPlanId: "p1",
              pricingPlanIds: ["p1"],
            },
          ],
        ]),
        pricingPlans: new Map([
          ["p1", { planId: "p1", name: "Standard", currency: "EUR", price: 1, isTaxable: false }],
        ]),
      },
    });

    const result = await fetchGbfsData(bbox, new Set(["bicycle"]), {
      ...dependencies(),
      resolveContributors,
    });

    expect(resolveContributors).toHaveBeenCalledTimes(1);
    expect(resolveContributors).toHaveBeenCalledWith(["gbfs"]);
    expect(result.stations).toHaveLength(2);
    expect(result.vehicles).toHaveLength(2);

    // Duplicate vehicleTypeId entries preserve the first entry's count (Array.prototype.find parity)
    expect(result.stations[0]?.vehicleTypeDetails?.map((d) => d.available)).toEqual([3, 3]);
    expect(result.stations[0]?.availableVehicles).toBe(8);

    // Mutating one station or vehicle must not affect siblings
    const st0 = result.stations[0];
    const st1 = result.stations[1];
    const v0 = result.vehicles[0];
    const v1 = result.vehicles[1];
    if (!st0 || !st1 || !v0 || !v1) throw new Error("Expected stations and vehicles");

    (st0.contributors as Array<{ sourceId: string; name: string }>).push({
      sourceId: "mutated",
      name: "Mutated",
    });
    if (st0.pricingDetails?.[0]) st0.pricingDetails[0].name = "Changed Plan";
    (v0.contributors as Array<{ sourceId: string; name: string }>).push({
      sourceId: "mutated-v",
      name: "Mutated V",
    });

    expect(st1.contributors).toEqual([
      { sourceId: "gbfs", name: "GBFS", attributionText: "GBFS feed" },
    ]);
    expect(st1.pricingDetails?.[0]?.name).toBe("Standard");
    expect(v1.contributors).toEqual([
      { sourceId: "gbfs", name: "GBFS", attributionText: "GBFS feed" },
    ]);
  });

  it("ignores malformed unused vehicle types when preparing matching bicycle stations", async () => {
    const bbox = { south: 50.0, west: 10.0, north: 51.0, east: 11.0 };
    const entry = {
      countryCode: "DE",
      name: "Mixed Fleet",
      location: "Example",
      systemId: "mixed-fleet",
      url: "https://mixed.example",
      autoDiscoveryUrl: "https://mixed.example/gbfs.json",
    };

    vi.mocked(catalog.loadCatalog).mockResolvedValue([entry]);
    vi.spyOn(catalog, "probeSystem").mockResolvedValue({
      bbox,
      vehicleTypes: new Set(["bicycle", "car"]),
      systemData: {
        systemInfo: { systemId: "mixed-fleet", name: "Mixed Fleet", timezone: "Europe/Berlin" },
        stations: [
          { stationId: "bike-st", name: "Bike Station", lat: 50.5, lon: 10.5, capacity: 10 },
        ],
        stationStatuses: new Map([
          [
            "bike-st",
            {
              stationId: "bike-st",
              isInstalled: true,
              isRenting: true,
              isReturning: true,
              numBikesAvailable: 4,
              numDocksAvailable: 6,
              vehicleTypesAvailable: [{ vehicleTypeId: "bike-1", count: 4 }],
            },
          ],
        ]),
        vehicles: [],
        vehicleTypes: new Map([
          [
            "bike-1",
            {
              vehicleTypeId: "bike-1",
              formFactor: "bicycle",
              propulsionType: "human",
              name: "City Bike",
              returnConstraint: "any_station",
            },
          ],
          [
            "malformed-car",
            {
              vehicleTypeId: "malformed-car",
              formFactor: "car",
              propulsionType: "electric",
              name: "Broken Car",
              returnConstraint: 123 as unknown as string,
            },
          ],
        ]),
        pricingPlans: new Map(),
      },
    });

    const result = await fetchGbfsData(bbox, new Set(["bicycle"]), dependencies());

    expect(result.stations).toHaveLength(1);
    expect(result.stations[0]).toMatchObject({
      id: "gbfs/mixed-fleet/bike-st",
      availableVehicles: 4,
      vehicleTypeDetails: [
        expect.objectContaining({
          id: "bike-1",
          name: "City Bike",
          returnConstraint: "any_station",
        }),
      ],
    });
  });
});
