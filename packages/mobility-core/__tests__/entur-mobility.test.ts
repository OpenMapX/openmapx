import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/cache.js", () => ({
  TTL: {
    sharedMobility: {
      stations: 300,
    },
  },
  withCache: vi.fn(
    async (_cache: unknown, _key: string, _ttl: number, fn: () => Promise<unknown>) => fn(),
  ),
}));

vi.mock("../src/gbfs-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/gbfs-catalog.js")>()),
  filterCatalogByBbox: vi.fn((entries: unknown[]) => entries),
}));

import type { CacheClient } from "../src/cache.js";
import {
  buildEnturGeofencingMapContext,
  enrichEnturMobilityItems,
  isEnturGbfsUrl,
} from "../src/entur-mobility.js";
import { filterCatalogByBbox, type GbfsCatalogClient } from "../src/gbfs-catalog.js";
import type { MobilityHttpTransport } from "../src/json-transport.js";
import type { SharedMobilityStation } from "../src/types/shared-mobility.js";

const transport: MobilityHttpTransport = {
  userAgent: "OpenMapX/test",
  fetchJson: vi.fn(),
  async fetchText(): Promise<string> {
    throw new Error("Unexpected text request");
  },
  hostMatchesAllowlist: () => false,
  privateFeedHostAllowlist: () => [],
};
const cache = {} as CacheClient;
const loadCatalog = vi.fn();
const catalog: GbfsCatalogClient = {
  clearCache: vi.fn(),
  loadCatalog,
  mayOperateIn: () => true,
  probeSystem: vi.fn(),
};

function dependencies() {
  return { cache, catalog, transport };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mockFetchJson(data: unknown) {
  vi.mocked(transport.fetchJson).mockResolvedValue(data);
}

function makeStation(overrides?: Partial<SharedMobilityStation>): SharedMobilityStation {
  return {
    id: "station-1",
    nativeId: "native-station-1",
    systemId: "entur-system",
    name: "Existing Station",
    coordinates: [10.75, 60.75],
    availableVehicles: 3,
    vehicleTypes: ["bicycle"],
    isActive: true,
    sources: ["gbfs/test"],
    ...overrides,
  };
}

const VOI_OSLO_CATALOG_ENTRY = {
  countryCode: "NO",
  location: "Oslo",
  name: "Voi Oslo",
  systemId: "voi-oslo",
  url: "https://example.com/voi-oslo",
  autoDiscoveryUrl: "https://api.entur.io/mobility/v2/gbfs/v3/voi-oslo/gbfs",
};

describe("isEnturGbfsUrl", () => {
  it("accepts the real Entur GBFS host", () => {
    expect(isEnturGbfsUrl("https://api.entur.io/mobility/v2/gbfs/v3/voioslo/gbfs")).toBe(true);
  });

  it("rejects a lookalike host carrying the path as a prefix", () => {
    expect(isEnturGbfsUrl("https://evil.example/api.entur.io/mobility/v2/gbfs/x")).toBe(false);
  });

  it("rejects a suffixed lookalike domain", () => {
    expect(isEnturGbfsUrl("https://api.entur.io.evil.example/mobility/v2/gbfs/x")).toBe(false);
  });

  it("rejects a malformed URL", () => {
    expect(isEnturGbfsUrl("not a url")).toBe(false);
  });
});

describe("buildEnturGeofencingMapContext", () => {
  it("clips returned geometry to the requested bbox", async () => {
    vi.mocked(loadCatalog).mockResolvedValue([VOI_OSLO_CATALOG_ENTRY]);
    mockFetchJson({
      data: {
        geofencingZones: [
          {
            systemId: "voi-oslo",
            geojson: {
              type: "FeatureCollection",
              features: [
                {
                  type: "Feature",
                  geometry: {
                    type: "Polygon",
                    coordinates: [
                      [
                        [9, 59],
                        [12, 59],
                        [12, 62],
                        [9, 62],
                        [9, 59],
                      ],
                    ],
                  },
                  properties: {
                    name: "No parking zone",
                    rules: [
                      {
                        vehicleTypeIds: ["scooter"],
                        rideStartAllowed: true,
                        rideEndAllowed: false,
                        rideThroughAllowed: true,
                        stationParking: false,
                      },
                    ],
                  },
                },
              ],
            },
          },
        ],
      },
    });

    const bbox = { west: 10, south: 60, east: 11, north: 61 };
    const context = await buildEnturGeofencingMapContext(bbox, {
      ...dependencies(),
      systemIds: ["voi-oslo"],
      vehicleTypeIds: ["scooter"],
    });

    expect(context?.geojson.features).toHaveLength(1);
    const geometry = context?.geojson.features[0]?.geometry;
    const ring = geometry?.type === "Polygon" ? (geometry.coordinates[0] ?? []) : [];
    expect(ring).toHaveLength(5);
    for (const [lng, lat] of ring) {
      expect(lng).toBeGreaterThanOrEqual(bbox.west);
      expect(lng).toBeLessThanOrEqual(bbox.east);
      expect(lat).toBeGreaterThanOrEqual(bbox.south);
      expect(lat).toBeLessThanOrEqual(bbox.north);
    }
  });

  it("filters out zones for other vehicle types", async () => {
    vi.mocked(loadCatalog).mockResolvedValue([VOI_OSLO_CATALOG_ENTRY]);
    mockFetchJson({
      data: {
        geofencingZones: [
          {
            systemId: "voi-oslo",
            geojson: {
              type: "FeatureCollection",
              features: [
                {
                  type: "Feature",
                  geometry: {
                    type: "Polygon",
                    coordinates: [
                      [
                        [10, 60],
                        [11, 60],
                        [11, 61],
                        [10, 61],
                        [10, 60],
                      ],
                    ],
                  },
                  properties: {
                    name: "Scooter only zone",
                    rules: [
                      {
                        vehicleTypeIds: ["scooter"],
                        rideStartAllowed: true,
                        rideEndAllowed: false,
                        rideThroughAllowed: true,
                        stationParking: false,
                      },
                    ],
                  },
                },
              ],
            },
          },
        ],
      },
    });

    const context = await buildEnturGeofencingMapContext(
      { west: 10, south: 60, east: 11, north: 61 },
      {
        ...dependencies(),
        systemIds: ["voi-oslo"],
        vehicleTypeIds: ["car"],
      },
    );

    expect(context).toBeNull();
  });

  it("resolves Entur systems from the catalog when no explicit system selection is provided", async () => {
    const bbox = { west: 10, south: 60, east: 11, north: 61 };
    vi.mocked(loadCatalog).mockResolvedValue([
      {
        countryCode: "NO",
        location: "Oslo",
        name: "Oslo Bysykkel",
        systemId: "oslobysykkel",
        url: "https://example.com/oslo",
        autoDiscoveryUrl: "https://api.entur.io/mobility/v2/gbfs/v3/oslobysykkel/gbfs",
      },
      {
        countryCode: "CH",
        location: "Switzerland",
        name: "sharedmobility.ch",
        systemId: "sharedmobility.ch",
        url: "https://sharedmobility.ch",
        autoDiscoveryUrl: "https://sharedmobility.ch/gbfs.json",
      },
    ]);

    vi.mocked(transport.fetchJson).mockImplementation(async (_url, options) => {
      const body = JSON.parse(String(options?.body));
      expect(body.variables.systemIds).toEqual(["oslobysykkel"]);
      return {
        data: {
          geofencingZones: [
            {
              systemId: "oslobysykkel",
              geojson: {
                type: "FeatureCollection",
                features: [
                  {
                    type: "Feature",
                    geometry: {
                      type: "Polygon",
                      coordinates: [
                        [
                          [10, 60],
                          [11, 60],
                          [11, 61],
                          [10, 61],
                          [10, 60],
                        ],
                      ],
                    },
                    properties: {
                      name: "No parking",
                      rules: [
                        {
                          vehicleTypeIds: ["bike"],
                          rideStartAllowed: true,
                          rideEndAllowed: false,
                          rideThroughAllowed: true,
                          stationParking: false,
                        },
                      ],
                    },
                  },
                ],
              },
            },
          ],
        },
      } as never;
    });

    const context = await buildEnturGeofencingMapContext(bbox, {
      ...dependencies(),
      vehicleTypeIds: ["bike"],
    });

    expect(filterCatalogByBbox).toHaveBeenCalledWith(expect.any(Array), bbox);
    expect(context?.geojson.features[0]?.properties?.systemId).toBe("oslobysykkel");
  });

  it("returns null when explicit systemIds are not Entur-hosted", async () => {
    vi.mocked(loadCatalog).mockResolvedValue([
      {
        countryCode: "DE",
        location: "Aachen",
        name: "Velocity Aachen",
        systemId: "esel_ac",
        url: "https://example.com/esel-ac",
        autoDiscoveryUrl: "https://gbfs.example.de/esel_ac/gbfs.json",
      },
    ]);
    const fetchSpy = vi.mocked(transport.fetchJson);

    const context = await buildEnturGeofencingMapContext(
      { west: 6, south: 50, east: 7, north: 51 },
      { ...dependencies(), systemIds: ["esel_ac", "dott-aachen", "nextbike_an"] },
    );

    expect(context).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("enrichEnturMobilityItems", () => {
  it("omits pricing and full vehicle-type resources from map-time enrichment", async () => {
    vi.mocked(loadCatalog).mockResolvedValue([
      {
        countryCode: "NO",
        location: "Norway",
        name: "Entur test",
        systemId: "entur-system",
        url: "https://example.com/feed",
        autoDiscoveryUrl: "https://api.entur.io/mobility/v2/gbfs/v3/manifest.json",
      },
    ]);
    const fetchSpy = vi
      .mocked(transport.fetchJson)
      .mockResolvedValue({ data: { stations: [], vehicles: [] } });

    await enrichEnturMobilityItems([makeStation()], [], { ...dependencies(), scope: "map" });

    const requestBody = String(fetchSpy.mock.calls[0]?.[1]?.body);
    expect(requestBody).not.toContain("pricingPlans");
    expect(requestBody).not.toContain("vehicleTypesAvailable");
    expect(requestBody).toContain("brandAssets");
  });

  it("merges Entur pricing into existing pricing without overwriting current details", async () => {
    vi.mocked(loadCatalog).mockResolvedValue([
      {
        countryCode: "NO",
        location: "Norway",
        name: "Entur test",
        systemId: "entur-system",
        url: "https://example.com/feed",
        autoDiscoveryUrl: "https://api.entur.io/mobility/v2/gbfs/v3/manifest.json",
      },
    ]);

    mockFetchJson({
      data: {
        stations: [
          {
            id: "native-station-1",
            address: null,
            postCode: null,
            region: null,
            rentalMethods: null,
            isVirtualStation: false,
            stationArea: null,
            rentalUris: null,
            pricingPlans: [
              {
                name: {
                  translation: [{ language: "en", value: "Entur unlock" }],
                },
                description: null,
                currency: "NOK",
                price: 10,
                perKmPricing: null,
                perMinPricing: null,
              },
            ],
            system: {
              id: "entur-system",
              url: "https://entur.example",
              purchaseUrl: null,
              name: {
                translation: [{ language: "en", value: "Entur Bikes" }],
              },
              operator: {
                name: {
                  translation: [{ language: "en", value: "Entur Operator" }],
                },
              },
              brandAssets: null,
              rentalApps: null,
            },
            vehicleTypesAvailable: [],
          },
        ],
        vehicles: [],
      },
    });

    const stations = [
      makeStation({
        pricingSummary: "1.50 EUR unlock",
        pricingDetails: [
          {
            name: "Existing unlock",
            currency: "EUR",
            flatRate: 1.5,
          },
        ],
      }),
    ];

    await enrichEnturMobilityItems(stations, [], dependencies());

    expect(stations[0]?.pricingSummary).toBe("1.50 EUR unlock");
    expect(stations[0]?.pricingDetails).toEqual([
      {
        name: "Existing unlock",
        currency: "EUR",
        flatRate: 1.5,
      },
      {
        name: "Entur unlock",
        description: undefined,
        currency: "NOK",
        flatRate: 10,
        perKmRate: undefined,
        perHourRate: undefined,
      },
    ]);
  });

  it("summarises the default plan of the vehicles at an Entur station", async () => {
    vi.mocked(loadCatalog).mockResolvedValue([
      {
        countryCode: "NO",
        location: "Norway",
        name: "Entur test",
        systemId: "entur-system",
        url: "https://example.com/feed",
        autoDiscoveryUrl: "https://api.entur.io/mobility/v2/gbfs/v3/manifest.json",
      },
    ]);

    mockFetchJson({
      data: {
        stations: [
          {
            id: "native-station-1",
            address: null,
            postCode: null,
            region: null,
            rentalMethods: null,
            isVirtualStation: false,
            stationArea: null,
            rentalUris: null,
            pricingPlans: [
              {
                name: {
                  translation: [{ language: "en", value: "Entur unlock" }],
                },
                description: null,
                currency: "NOK",
                price: 10,
                perKmPricing: null,
                perMinPricing: null,
              },
            ],
            system: {
              id: "entur-system",
              url: "https://entur.example",
              purchaseUrl: null,
              name: {
                translation: [{ language: "en", value: "Entur Bikes" }],
              },
              operator: {
                name: {
                  translation: [{ language: "en", value: "Entur Operator" }],
                },
              },
              brandAssets: null,
              rentalApps: null,
            },
            vehicleTypesAvailable: [
              { vehicleType: { id: "bike", formFactor: "BICYCLE" } },
              {
                vehicleType: {
                  id: "scooter",
                  formFactor: "SCOOTER",
                  defaultPricingPlan: {
                    name: { translation: [{ language: "en", value: "Pay per ride" }] },
                    currency: "NOK",
                    price: 10,
                    perMinPricing: [{ rate: 2.5, interval: 1 }],
                  },
                  pricingPlans: [
                    {
                      name: { translation: [{ language: "en", value: "Member" }] },
                      currency: "NOK",
                      price: 0,
                      perMinPricing: [{ rate: 1, interval: 1 }],
                    },
                  ],
                },
              },
            ],
          },
        ],
        vehicles: [],
      },
    });

    const listed = { id: "transitous/type/scooter", nativeId: "scooter", name: "", available: 2 };
    const stations = [makeStation({ vehicleTypeDetails: [listed] })];
    await enrichEnturMobilityItems(stations, [], dependencies());

    expect(stations[0]?.pricingSummary).toBe("10.00 NOK + 150.00 NOK/h");
    // Entur describes the type the station already counts and adds none to it.
    expect(stations[0]?.vehicleTypeDetails).toEqual([
      expect.objectContaining({ ...listed, formFactor: "scooter_standing" }),
    ]);
  });
});
