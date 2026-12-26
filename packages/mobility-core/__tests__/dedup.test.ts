import { afterEach, assert, describe, expect, it, vi } from "vitest";

vi.mock("../src/geo.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/geo.js")>();
  return { ...actual, haversineMeters: vi.fn(), diceSimilarity: vi.fn() };
});

import { dedupStations, dedupVehicles } from "../src/dedup.js";
import { diceSimilarity, haversineMeters } from "../src/geo.js";
import type { SharedMobilityStation, SharedMobilityVehicle } from "../src/types/shared-mobility.js";

const mockHaversine = vi.mocked(haversineMeters);
const mockDice = vi.mocked(diceSimilarity);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makeStation(
  overrides: Partial<SharedMobilityStation> &
    Pick<SharedMobilityStation, "id" | "name" | "coordinates">,
): SharedMobilityStation {
  return {
    availableVehicles: 3,
    vehicleTypes: ["bicycle"],
    isActive: true,
    systemId: "shared-test-system",
    sources: ["citybikes/test"],
    ...overrides,
  };
}

describe("dedupStations", () => {
  it("returns empty array for empty input", () => {
    expect(dedupStations([])).toEqual([]);
  });

  it("returns single station as-is", () => {
    const station = makeStation({
      id: "s1",
      name: "Station A",
      coordinates: [13.377, 52.52],
    });
    const result = dedupStations([station]);
    expect(result).toHaveLength(1);
    expect(result[0]?.id).toBe("s1");
    expect(result[0]?.name).toBe("Station A");
  });

  it("deduplicates by exact coordinate match at 4dp and merges source attribution", () => {
    // Both will have the same coordKey via toFixed(4)
    const a = makeStation({
      id: "s1",
      name: "Station A",
      coordinates: [13.37700001, 52.52000001],
      sources: ["gbfs/lime"],
    });
    const b = makeStation({
      id: "s2",
      name: "Station B",
      coordinates: [13.37700002, 52.52000002],
      sources: ["gbfs/bolt"],
    });
    // haversineMeters should not even be called for exact coord match
    const result = dedupStations([a, b]);
    expect(result).toHaveLength(1);
    expect(result[0]?.id).toBe("s1");
    expect(result[0]?.sources).toEqual(["gbfs/lime", "gbfs/bolt"]);
  });

  it("keeps legacy source scopes separate from declared systems at the same location", () => {
    const a = makeStation({
      id: "a",
      name: "Alpha",
      coordinates: [13, 52],
      systemId: undefined,
      sources: ["legacy"],
    });
    const b = makeStation({
      id: "b",
      name: "Alpha",
      coordinates: [13, 52],
      systemId: '["legacy"]',
    });
    const c = { ...a, id: "c", capacity: 7 };
    expect(dedupStations([a, b, c])).toMatchObject([{ id: "a", capacity: 7 }, { id: "b" }]);
  });

  it("keeps nearby stations with unrelated names on opposite sides of a grid boundary", () => {
    const a = makeStation({ id: "a", name: "Alpha", coordinates: [13.000049, 52] });
    const b = makeStation({ id: "b", name: "Beta", coordinates: [13.000051, 52] });
    mockHaversine.mockReturnValue(0.14);
    mockDice.mockReturnValue(0);
    expect(dedupStations([a, b])).toHaveLength(2);
  });

  it("deduplicates when within 50m and name similarity > 0.6", () => {
    const a = makeStation({
      id: "s1",
      name: "Alexanderplatz Station",
      coordinates: [13.41, 52.521],
      sources: ["gbfs/lime"],
    });
    const b = makeStation({
      id: "s2",
      name: "Alexanderplatz Bikes",
      coordinates: [13.4103, 52.5213],
      sources: ["citybikes/nextbike"],
    });

    // Different 4dp keys, so fuzzy check runs
    mockHaversine.mockReturnValue(30); // within 50m
    mockDice.mockReturnValue(0.7); // > 0.6

    const result = dedupStations([a, b]);
    expect(result).toHaveLength(1);
    expect(result[0]?.id).toBe("s1");
  });

  it("keeps both when within 50m but name similarity <= 0.6", () => {
    const a = makeStation({
      id: "s1",
      name: "Lime Bikes Central",
      coordinates: [13.41, 52.521],
      sources: ["gbfs/lime"],
    });
    const b = makeStation({
      id: "s2",
      name: "Hauptbahnhof Parking",
      coordinates: [13.4103, 52.5213],
      sources: ["citybikes/nextbike"],
    });

    mockHaversine.mockReturnValue(30); // within 50m
    mockDice.mockReturnValue(0.3); // <= 0.6

    const result = dedupStations([a, b]);
    expect(result).toHaveLength(2);
    expect(result[0]?.id).toBe("s1");
    expect(result[1]?.id).toBe("s2");
  });

  it("keeps both when > 50m apart regardless of name similarity", () => {
    const a = makeStation({
      id: "s1",
      name: "Station Alpha",
      coordinates: [13.41, 52.521],
    });
    const b = makeStation({
      id: "s2",
      name: "Station Alpha",
      coordinates: [13.42, 52.531],
    });

    mockHaversine.mockReturnValue(200); // > 50m

    const result = dedupStations([a, b]);
    expect(result).toHaveLength(2);
  });

  it("input order is priority order — first wins", () => {
    const primary = makeStation({
      id: "live-1",
      name: "Cambio Station",
      coordinates: [13.41, 52.521],
      sources: ["cambio-live"],
      availableVehicles: 5,
    });
    const secondary = makeStation({
      id: "open-1",
      name: "Cambio Station",
      coordinates: [13.4103, 52.5213],
      sources: ["open-data"],
      availableVehicles: 0,
    });

    mockHaversine.mockReturnValue(25); // within 50m
    mockDice.mockReturnValue(1.0); // identical name

    const result = dedupStations([primary, secondary]);
    expect(result).toHaveLength(1);
    expect(result[0]?.id).toBe("live-1");
    expect(result[0]?.sources).toEqual(["cambio-live", "open-data"]);
    expect(result[0]?.availableVehicles).toBe(5);
  });

  it("fills missing station detail fields from later duplicate sources", () => {
    const primary = makeStation({
      id: "s1",
      name: "Station A",
      coordinates: [13.41, 52.521],
      sources: ["gbfs/test"],
      website: undefined,
      pricingSummary: undefined,
      rentalUris: undefined,
    });
    const enrichment = makeStation({
      id: "s2",
      name: "Station A",
      coordinates: [13.41001, 52.52101],
      sources: ["entur-mobility"],
      website: "https://operator.example",
      pricingSummary: "10.90 NOK + 150.00 NOK/h",
      rentalUris: { ios: "ios://example" },
      address: { city: "Oslo" },
    });

    const result = dedupStations([primary, enrichment]);

    expect(result).toHaveLength(1);
    expect(result[0]?.website).toBe("https://operator.example");
    expect(result[0]?.pricingSummary).toBe("10.90 NOK + 150.00 NOK/h");
    expect(result[0]?.rentalUris).toEqual({
      web: undefined,
      android: undefined,
      ios: "ios://example",
    });
    expect(result[0]?.address).toEqual({
      street: undefined,
      city: "Oslo",
      postcode: undefined,
      country: undefined,
    });
  });

  it("handles a mix of exact matches, fuzzy matches, and distinct stations", () => {
    const s1 = makeStation({
      id: "s1",
      name: "Station One",
      coordinates: [13.41, 52.521],
    });
    const s1dup = makeStation({
      id: "s1-dup",
      name: "Station One Copy",
      // Same 4dp key as s1
      coordinates: [13.41000001, 52.52100001],
    });
    const s2 = makeStation({
      id: "s2",
      name: "Station Two",
      coordinates: [13.42, 52.53],
    });
    const s2fuzzy = makeStation({
      id: "s2-fuzzy",
      name: "Station Two Nearby",
      coordinates: [13.4203, 52.5303],
    });
    const s3 = makeStation({
      id: "s3",
      name: "Station Three",
      coordinates: [14.0, 51.0],
    });

    // s2fuzzy vs s1 → far apart
    // s2fuzzy vs s2 → close + similar name
    mockHaversine.mockImplementation((lat1, _lng1, lat2, _lng2) => {
      // s2fuzzy checking against s1
      if (lat1 === 52.5303 && lat2 === 52.521) return 1200;
      // s2fuzzy checking against s2
      if (lat1 === 52.5303 && lat2 === 52.53) return 40;
      return 9999;
    });
    mockDice.mockReturnValue(0.8);

    const result = dedupStations([s1, s1dup, s2, s2fuzzy, s3]);
    expect(result).toHaveLength(3);
    expect(result.map((s) => s.id)).toEqual(["s1", "s2", "s3"]);
  });

  it("keeps two IDs of one system apart, however close and alike they are", () => {
    mockHaversine.mockReturnValue(10);
    mockDice.mockReturnValue(0.9);
    const north = makeStation({
      id: "north",
      nativeId: "1",
      name: "Rosenthaler Platz Nord",
      coordinates: [13.4, 52.53],
    });
    const south = { ...north, id: "south", nativeId: "2", name: "Rosenthaler Platz Süd" };
    const across = makeStation({
      ...south,
      id: "across",
      nativeId: "3",
      coordinates: [13.4002, 52.53],
    });
    const unnumbered = { ...south, id: "unnumbered", nativeId: undefined };

    const result = dedupStations([north, south, across, unnumbered]);

    expect(result.map((station) => station.id)).toEqual(["north", "south", "across"]);
  });

  it("recognizes a station of another system by its booking link and point", () => {
    const motis = makeStation({
      id: "motis",
      nativeId: "72228",
      systemId: "de-NextbikeBerlin",
      name: "Halensee",
      coordinates: [13.29121, 52.496986],
      rentalUris: { web: "https://nxtb.it/p/72228" },
    });
    const direct = { ...motis, id: "direct", systemId: "nextbike_bn", capacity: 8 };
    const elsewhere = makeStation({
      ...direct,
      id: "elsewhere",
      nativeId: "1",
      coordinates: [13.29122, 52.496986],
    });
    const unlinked = { ...direct, id: "unlinked", rentalUris: {} };

    const result = dedupStations([motis, direct, elsewhere, unlinked]);

    expect(result.map((station) => station.id)).toEqual(["motis", "elsewhere"]);
    expect(result[0]?.capacity).toBe(8);
  });

  it("passes lowercase trimmed names to diceSimilarity", () => {
    const a = makeStation({
      id: "s1",
      name: "  Station Alpha  ",
      coordinates: [13.41, 52.521],
    });
    const b = makeStation({
      id: "s2",
      name: "  Station ALPHA  ",
      coordinates: [13.4103, 52.5213],
    });

    mockHaversine.mockReturnValue(30);
    mockDice.mockReturnValue(1.0);

    dedupStations([a, b]);
    expect(mockDice).toHaveBeenCalledWith("station alpha", "station alpha");
  });

  it("passes lat/lng in correct order to haversineMeters (lat1, lng1, lat2, lng2)", () => {
    const a = makeStation({
      id: "s1",
      name: "A",
      coordinates: [13.41, 52.52],
    });
    const b = makeStation({
      id: "s2",
      name: "B",
      coordinates: [13.42, 52.53],
    });

    mockHaversine.mockReturnValue(200);

    dedupStations([a, b]);
    // Source code calls haversineMeters(s.coordinates[1], s.coordinates[0], existing.coordinates[1], existing.coordinates[0])
    // b is the new station (s), a is existing
    expect(mockHaversine).toHaveBeenCalledWith(52.53, 13.42, 52.52, 13.41);
  });
});

describe("dedupStations availability", () => {
  it("keeps a later duplicate's stated availability over an absent one", () => {
    const {
      availableVehicles: _available,
      isActive: _active,
      ...base
    } = makeStation({
      id: "static",
      name: "Station",
      coordinates: [13.377, 52.52],
      capacity: 4,
    });
    const live = makeStation({
      id: "live",
      name: "Station",
      coordinates: [13.377, 52.52],
      availableVehicles: 0,
      isActive: false,
    });

    const [merged] = dedupStations([base, live]);

    assert.isDefined(merged);
    expect(merged.id).toBe("static");
    expect(merged.availableVehicles).toBe(0);
    expect(merged.isActive).toBe(false);
    expect(merged.capacity).toBe(4);
  });

  it("does not let an absent duplicate erase stated availability", () => {
    const live = makeStation({
      id: "live",
      name: "Station",
      coordinates: [13.377, 52.52],
      availableVehicles: 2,
    });
    const {
      availableVehicles: _available,
      isActive: _active,
      ...base
    } = makeStation({
      id: "static",
      name: "Station",
      coordinates: [13.377, 52.52],
    });

    const [merged] = dedupStations([live, base]);

    assert.isDefined(merged);
    expect(merged.availableVehicles).toBe(2);
    expect(merged.isActive).toBe(true);
  });
});

describe("dedupVehicles", () => {
  const motis: SharedMobilityVehicle = {
    id: "motis-local/berlin/vehicle/one",
    systemId: "berlin",
    nativeId: "one",
    servingOrigin: "motis-local",
    formFactor: "scooter_standing",
    isReserved: false,
    isDisabled: false,
    coordinates: [13, 52],
    sources: ["motis"],
    contributors: [{ sourceId: "motis", name: "MOTIS" }],
  };
  const direct: SharedMobilityVehicle = {
    ...motis,
    id: "gbfs/berlin/one",
    servingOrigin: undefined,
    sources: ["gbfs/berlin"],
    contributors: [{ sourceId: "gbfs", name: "GBFS" }],
  };

  it("uses input priority and does not credit a discarded duplicate", () => {
    const other = { ...direct, id: "gbfs/berlin/two", nativeId: "two" };
    expect(dedupVehicles([{ ...motis }, direct, other])).toMatchObject([
      {
        id: "motis-local/berlin/vehicle/one",
        sources: ["motis"],
        contributors: [{ sourceId: "motis" }],
      },
      { id: "gbfs/berlin/two" },
    ]);
    expect(dedupVehicles([{ ...direct }, motis, other])).toMatchObject([
      { id: "gbfs/berlin/one", sources: ["gbfs/berlin"], contributors: [{ sourceId: "gbfs" }] },
      { id: "gbfs/berlin/two" },
    ]);
  });

  it("keeps malformed upstream IDs separate instead of aborting the inventory", () => {
    const malformed: SharedMobilityVehicle = JSON.parse(JSON.stringify({ ...direct, nativeId: 1 }));
    const other: SharedMobilityVehicle = JSON.parse(JSON.stringify({ ...direct, systemId: 1 }));
    expect(dedupVehicles([motis, malformed, other])).toHaveLength(3);
  });

  it("requires a scoped native ID, never a path suffix, source label or location", () => {
    const unscoped = { ...direct, systemId: undefined };
    const missing = { ...direct, nativeId: undefined };
    const blank = { ...direct, nativeId: "" };
    const vehicles = [motis, missing, blank, unscoped, { ...unscoped, id: "unknown/one" }];
    expect(dedupVehicles(vehicles)).toEqual(vehicles);
  });

  it("keeps a native ID unique to a system, including for direct-only results", () => {
    const other = { ...direct, id: "gbfs/aachen/one", systemId: "aachen" };
    expect(dedupVehicles([direct, other])).toEqual([direct, other]);
    expect(dedupVehicles([motis, other])).toEqual([motis, other]);
  });

  it("uses an explicit provider as a fallback when a system ID is absent", () => {
    const viaProvider = { ...direct, systemId: undefined, providerId: "berlin" };
    expect(dedupVehicles([motis, viaProvider])).toEqual([motis]);
  });

  it("recognizes a vehicle that several systems list by its booking link and point", () => {
    const car = { ...motis, rentalUris: { web: "https://rental.example/car-1" } };
    const oslo = { ...car, id: "oslo", systemId: "oslo" };
    const sandvika = { ...car, id: "sandvika", systemId: "sandvika", batteryLevel: 83 };
    const direct = { ...sandvika, id: "direct", rentalUris: undefined };
    expect(dedupVehicles([{ ...oslo }, sandvika, direct])).toEqual([{ ...oslo, batteryLevel: 83 }]);
  });

  it("recognizes a vehicle that a second feed of its system lists under another ID", () => {
    const rentalUris = { web: "https://nxtb.it/p/7" };
    const place = { ...direct, id: "nextbike/7", nativeId: "7", rentalUris };
    const rotating = { ...place, id: "gbfs/x", nativeId: "x", sources: ["gbfs/nextbike"] };
    expect(dedupVehicles([{ ...motis, rentalUris }, place, rotating])).toEqual([
      { ...motis, rentalUris },
    ]);
  });

  it("keeps the vehicles that share the operator's link and point, in any order", () => {
    const shared = { ...motis, rentalUris: { ios: "https://operator.example/app" } };
    const second = { ...shared, id: "second", nativeId: "two" };
    const other = { ...shared, id: "other", systemId: "b" };
    expect(dedupVehicles([other, shared, second])).toEqual([other, shared, second]);
    expect(dedupVehicles([shared, second, other])).toEqual([shared, second, other]);
  });

  it("leaves out an unavailable vehicle that another system lists as available", () => {
    const rentalUris = { web: "https://nxtb.it/p/7" };
    const reserved = { ...motis, rentalUris, isReserved: true };
    const listed = { ...direct, id: "nextbike/7", systemId: "nextbike", nativeId: "7", rentalUris };
    const next = { ...listed, id: "nextbike/8", nativeId: "8", rentalUris: { web: "https://b" } };
    expect(dedupVehicles([listed, next], [reserved])).toEqual([next]);
  });
});
