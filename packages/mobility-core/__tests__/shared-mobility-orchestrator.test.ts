import { describe, expect, it, vi } from "vitest";
import {
  getSharedMobilityOperationsState,
  mergeMotisFirstInventory,
  orchestrateSharedMobility,
} from "../src/shared-mobility-orchestrator.js";
import type {
  MotisRentalSnapshot,
  SharedMobilityStation,
  SharedMobilityVehicle,
} from "../src/types/shared-mobility.js";

const bbox = { west: 10, south: 50, east: 11, north: 51 };

function station(overrides: Partial<SharedMobilityStation> = {}): SharedMobilityStation {
  return {
    id: "station",
    nativeId: "station-native",
    providerId: "provider",
    name: "Central",
    coordinates: [10.5, 50.5],
    availableVehicles: 2,
    vehicleTypes: ["bicycle"],
    isActive: true,
    isRenting: true,
    isReturning: true,
    sources: ["motis"],
    servingOrigin: "motis-local",
    ...overrides,
  };
}

function vehicle(overrides: Partial<SharedMobilityVehicle> = {}): SharedMobilityVehicle {
  return {
    id: "vehicle",
    nativeId: "vehicle-native",
    providerId: "provider",
    coordinates: [10.5, 50.5],
    formFactor: "bicycle",
    isReserved: false,
    isDisabled: false,
    sources: ["motis"],
    servingOrigin: "motis-local",
    ...overrides,
  };
}

function snapshot(overrides: Partial<MotisRentalSnapshot> = {}): MotisRentalSnapshot {
  return {
    origin: "motis-local",
    providers: [],
    providerGroups: [],
    stations: [station()],
    vehicles: [vehicle()],
    zones: [],
    completeness: {
      providers: true,
      providerGroups: true,
      stations: true,
      vehicles: true,
      zones: true,
      warnings: [],
    },
    ...overrides,
  };
}

describe("mergeMotisFirstInventory", () => {
  it("keeps MOTIS operational fields while filling approved metadata", () => {
    const merged = mergeMotisFirstInventory({ stations: [station()], vehicles: [vehicle()] }, [
      {
        stations: [
          station({
            coordinates: [1, 2],
            availableVehicles: 99,
            isRenting: false,
            address: { street: "Main 1" },
            pricingSummary: "€1",
            sources: ["direct"],
            servingOrigin: undefined,
          }),
        ],
        vehicles: [
          vehicle({
            coordinates: [1, 2],
            isDisabled: true,
            stationId: "wrong",
            batteryLevel: 80,
            rangeMeters: 12_000,
            sources: ["direct"],
            servingOrigin: undefined,
          }),
        ],
      },
    ]);
    expect(merged.stations[0]).toMatchObject({
      coordinates: [10.5, 50.5],
      availableVehicles: 2,
      isRenting: true,
      address: { street: "Main 1" },
      pricingSummary: "€1",
      sources: ["motis", "direct"],
    });
    expect(merged.vehicles[0]).toMatchObject({
      coordinates: [10.5, 50.5],
      isDisabled: false,
      batteryLevel: 80,
      rangeMeters: 12_000,
    });
  });

  it("indexes supplements in adapter order, crediting only retained vehicle metadata", () => {
    const first = vehicle({
      id: "first",
      sources: ["first"],
      servingOrigin: undefined,
      systemId: "local",
      providerId: undefined,
      contributors: [],
      batteryLevel: 0,
    });
    const extra = {
      ...first,
      id: "second",
      sources: ["second"],
      coordinates: [1, 2] as [number, number],
      batteryLevel: 90,
      rangeMeters: 100,
      contributors: [{ sourceId: "second", name: "Second" }],
    };
    const repeated = {
      ...extra,
      id: "third",
      sources: ["third"],
      contributors: [{ sourceId: "third", name: "Third" }],
    };
    const merged = mergeMotisFirstInventory({ stations: [], vehicles: [] }, [
      { stations: [], vehicles: [first] },
      { stations: [], vehicles: [extra, { ...extra, id: "other", systemId: "remote" }] },
      { stations: [], vehicles: [repeated] },
    ]);
    expect(merged.vehicles).toMatchObject([
      {
        id: "first",
        coordinates: [10.5, 50.5],
        batteryLevel: 0,
        rangeMeters: 100,
        sources: ["first", "second"],
        contributors: [{ sourceId: "second", name: "Second" }],
      },
      { id: "other", systemId: "remote" },
    ]);
    expect(first.rangeMeters).toBeUndefined();
    expect(first.contributors).toEqual([]);
  });

  it("does not cross explicit system boundaries even with a common provider and location", () => {
    const merged = mergeMotisFirstInventory(
      { stations: [station({ systemId: "north" })], vehicles: [vehicle({ systemId: "north" })] },
      [
        {
          stations: [station({ id: "other", systemId: "south" })],
          vehicles: [vehicle({ id: "other", systemId: "south" })],
        },
      ],
    );
    expect(merged.stations.map((s) => s.id)).toEqual(["station", "other"]);
    expect(merged.vehicles.map((v) => v.id)).toEqual(["vehicle", "other"]);
  });

  it("keeps MOTIS status authoritative on a spatial station match without a native ID", () => {
    const cached = station({
      isActive: false,
      isRenting: false,
      isReturning: false,
      availableVehicles: 0,
    });
    const direct = station({
      id: "nearby",
      nativeId: undefined,
      isActive: true,
      capacity: 8,
      sources: ["direct"],
      servingOrigin: undefined,
    });
    const merged = mergeMotisFirstInventory({ stations: [cached], vehicles: [] }, [
      { stations: [direct], vehicles: [] },
    ]);
    expect(merged.stations).toMatchObject([
      { id: "station", isActive: false, availableVehicles: 0, capacity: 8 },
    ]);
  });

  it("leaves out the vehicles a listed station already counts", () => {
    const empty = station({
      id: "empty",
      nativeId: "empty",
      coordinates: [10.6, 50.5],
      availableVehicles: 0,
    });
    const parked = (nativeId: string, stationId?: string) =>
      vehicle({ id: nativeId, nativeId, stationId });
    const merged = mergeMotisFirstInventory(
      {
        stations: [station(), empty],
        vehicles: [
          parked("counted", "station"),
          parked("uncounted", "empty"),
          parked("out-of-view", "elsewhere"),
          parked("free"),
        ],
      },
      [{ stations: [], vehicles: [vehicle({ id: "direct", nativeId: "counted" })] }],
    );
    expect(merged.vehicles.map(({ id }) => id)).toEqual(["uncounted", "out-of-view", "free"]);
  });

  it("leaves out the vehicles at a station that is listed under another ID", () => {
    const merged = mergeMotisFirstInventory({ stations: [station()], vehicles: [] }, [
      {
        stations: [station({ id: "direct", sources: ["direct"] })],
        vehicles: [vehicle({ id: "parked", stationId: "direct" })],
      },
    ]);
    expect(merged.stations.map(({ id }) => id)).toEqual(["station"]);
    expect(merged.vehicles).toEqual([]);
  });

  it("does not merge the same native id across providers", () => {
    const merged = mergeMotisFirstInventory({ stations: [], vehicles: [vehicle()] }, [
      { stations: [], vehicles: [vehicle({ providerId: "competitor", id: "other" })] },
    ]);
    expect(merged.vehicles).toHaveLength(2);
  });
});

describe("orchestrateSharedMobility", () => {
  it.each(["empty", "rejection", "deadline"] as const)(
    "reports a supplement %s through the same decision used for provider metrics",
    async (outcome) => {
      vi.useFakeTimers();
      try {
        const late = Promise.withResolvers<{
          stations: SharedMobilityStation[];
          vehicles: SharedMobilityVehicle[];
        }>();
        const onDecision = vi.fn();
        const pending = orchestrateSharedMobility(bbox, {
          category: "bike",
          motisFormFactors: ["bicycle"],
          fetchMotis: async () => snapshot(),
          onDecision,
          adapters: [
            {
              id: "supplement",
              fetch: async () => {
                if (outcome === "rejection") throw new Error("offline");
                if (outcome === "deadline") return late.promise;
                return { stations: [], vehicles: [] };
              },
            },
          ],
        });
        await vi.advanceTimersByTimeAsync(15_000);
        const result = await pending;
        expect(result.stations).toEqual([station()]);
        expect(result.decision).toEqual({
          local: "healthy",
          partial: outcome !== "empty",
          calledAdapters: ["supplement"],
        });
        expect(onDecision).toHaveBeenCalledWith(result.decision);
        late.resolve({ stations: [station({ id: "late" })], vehicles: [] });
        await vi.advanceTimersByTimeAsync(1);
        expect(onDecision).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("queries MOTIS and every adapter even when the local inventory is complete", async () => {
    const fetchMotis = vi.fn().mockResolvedValue(snapshot());
    const direct = vi.fn().mockResolvedValue({ stations: [], vehicles: [] });
    const proprietary = vi.fn().mockResolvedValue({ stations: [], vehicles: [] });
    const result = await orchestrateSharedMobility(bbox, {
      category: "bike",
      motisFormFactors: ["bicycle"],
      fetchMotis,
      adapters: [
        { id: "direct-gbfs", fetch: direct },
        { id: "felyx", fetch: proprietary },
      ],
    });
    expect(fetchMotis).toHaveBeenCalledTimes(1);
    expect(direct).toHaveBeenCalledTimes(1);
    expect(proprietary).toHaveBeenCalledTimes(1);
    expect(result.decision).toEqual({
      local: "healthy",
      calledAdapters: ["direct-gbfs", "felyx"],
      partial: false,
    });
  });

  it("asks the adapters while MOTIS is still answering", async () => {
    const motis = Promise.withResolvers<ReturnType<typeof snapshot>>();
    const direct = vi
      .fn()
      .mockResolvedValue({ stations: [station({ id: "direct" })], vehicles: [] });
    const pending = orchestrateSharedMobility(bbox, {
      category: "bike",
      motisFormFactors: ["bicycle"],
      fetchMotis: () => motis.promise,
      adapters: [{ id: "direct-gbfs", fetch: direct }],
    });
    expect(direct).toHaveBeenCalledTimes(1);

    motis.resolve(snapshot({ stations: [], vehicles: [] }));
    expect((await pending).stations.map((entry) => entry.id)).toEqual(["direct"]);
  });

  it("adds direct inventory to an empty but complete local result", async () => {
    const direct = vi
      .fn()
      .mockResolvedValue({ stations: [station({ id: "direct" })], vehicles: [] });
    const result = await orchestrateSharedMobility(bbox, {
      category: "bike",
      motisFormFactors: ["bicycle"],
      fetchMotis: vi.fn().mockResolvedValue(snapshot({ stations: [], vehicles: [] })),
      adapters: [{ id: "direct-gbfs", fetch: direct }],
    });
    expect(direct).toHaveBeenCalledTimes(1);
    expect(result.stations.map((entry) => entry.id)).toEqual(["direct"]);
  });

  it("marks a partial local capability and still queries every adapter", async () => {
    const direct = vi.fn().mockResolvedValue({ stations: [], vehicles: [] });
    const proprietary = vi.fn().mockResolvedValue({ stations: [], vehicles: [] });
    const partial = snapshot();
    partial.completeness.vehicles = false;
    const result = await orchestrateSharedMobility(bbox, {
      category: "scooter",
      motisFormFactors: ["scooter_standing"],
      fetchMotis: vi.fn().mockResolvedValue(partial),
      adapters: [
        { id: "direct", fetch: direct },
        { id: "felyx", fetch: proprietary },
      ],
    });
    expect(direct).toHaveBeenCalledTimes(1);
    expect(proprietary).toHaveBeenCalledTimes(1);
    expect(result.decision).toMatchObject({ local: "partial", partial: true });
  });

  it("publishes bounded decision state per category", async () => {
    await orchestrateSharedMobility(bbox, {
      category: "bike",
      motisFormFactors: ["bicycle"],
      fetchMotis: vi.fn().mockResolvedValue(snapshot()),
      adapters: [
        {
          id: "direct",
          fetch: vi.fn().mockResolvedValue({ stations: [], vehicles: [] }),
        },
      ],
    });

    const state = getSharedMobilityOperationsState();
    expect(Object.keys(state)).toEqual(["decisions"]);
    expect(state.decisions.find((record) => record.category === "bike")).toEqual({
      category: "bike",
      decision: { local: "healthy", calledAdapters: ["direct"], partial: false },
      recordedAt: expect.any(String),
    });
    for (const record of state.decisions) {
      expect(Object.keys(record).sort()).toEqual(["category", "decision", "recordedAt"]);
      expect(Object.keys(record.decision).sort()).toEqual(["calledAdapters", "local", "partial"]);
    }
  });
});

it("keeps duplicate no-op supplements uncredited but credits retained gap fills", () => {
  const a = { sourceId: "a", name: "A" };
  const b = { sourceId: "b", name: "B" };
  const primary = station({
    sources: ["a"],
    contributors: [a],
    address: { street: "Known" },
    capacity: 10,
    branding: { name: "Known" },
    rentalApps: {},
    rentalUris: {},
    website: "https://a.example",
    vehicleTypeDetails: [],
    vehicleClassNames: [],
    pricingSummary: "Known",
    pricingDetails: [],
    crossStreet: "Known",
  });
  const duplicate = {
    ...structuredClone(primary),
    sources: ["b"],
    contributors: [b],
    availableVehicles: 99,
  };
  const noOp = mergeMotisFirstInventory({ stations: [primary], vehicles: [] }, [
    { stations: [duplicate], vehicles: [] },
  ]);
  expect(noOp.stations[0]?.sources).toEqual(["a"]);
  expect(noOp.stations[0]?.contributors).toEqual([a]);
  const gap = station({ sources: ["a"], contributors: [a] });
  const filled = mergeMotisFirstInventory({ stations: [gap], vehicles: [] }, [
    { stations: [duplicate], vehicles: [] },
  ]);
  expect(filled.stations[0]?.address).toEqual({ street: "Known" });
  expect(filled.stations[0]?.contributors).toEqual([a, b]);
});

describe("orchestrator cloning isolation and contributor memoization", () => {
  it("deeply isolates returned inventory from caller-owned inputs on nested fields", () => {
    const motisStation = station({
      id: "st-1",
      nativeId: "st-1",
      branding: { name: "Brand A", color: "#112233" },
      address: { street: "Main 1", city: "Berlin" },
      rentalUris: { web: "https://example.test/st/1" },
      vehicleTypeDetails: [{ id: "vt-1", name: "Bike", available: 2, accessories: ["basket"] }],
      contributors: [{ sourceId: "motis", name: "MOTIS" }],
    });
    const motisVehicle = vehicle({
      id: "veh-1",
      nativeId: "veh-1",
      branding: { name: "Brand A", color: "#112233" },
      rentalUris: { web: "https://example.test/v/1" },
      contributors: [{ sourceId: "motis", name: "MOTIS" }],
    });
    const suppStation = station({
      id: "gbfs-st-2",
      nativeId: "st-2",
      coordinates: [10.8, 50.8],
      sources: ["gbfs"],
      branding: { name: "Brand B", color: "#445566" },
      contributors: [{ sourceId: "gbfs", name: "GBFS" }],
    });

    const beforeMotis = structuredClone({ stations: [motisStation], vehicles: [motisVehicle] });
    const beforeSupp = structuredClone({ stations: [suppStation], vehicles: [] });

    const merged = mergeMotisFirstInventory(
      { stations: [motisStation], vehicles: [motisVehicle] },
      [{ stations: [suppStation], vehicles: [] }],
    );

    // Mutate nested fields across returned stations and vehicles
    const outSt = merged.stations[0];
    const outSuppSt = merged.stations[1];
    const outVeh = merged.vehicles[0];
    if (!outSt || !outSuppSt || !outVeh) throw new Error("Expected merged items");

    outSt.coordinates[0] = 99;
    if (outSt.branding) outSt.branding.color = "#ffffff";
    if (outSt.address) outSt.address.street = "Changed";
    if (outSt.rentalUris) outSt.rentalUris.web = "https://mutated.test";
    outSt.vehicleTypeDetails?.[0]?.accessories?.push("lock");
    outSt.sources.push("mutated");
    (outSt.contributors as Array<{ sourceId: string; name: string }>).push({
      sourceId: "mutated",
      name: "Mutated",
    });

    if (outSuppSt.branding) outSuppSt.branding.name = "Mutated B";
    outVeh.coordinates[1] = -99;
    if (outVeh.branding) outVeh.branding.color = "#000000";
    outVeh.sources.push("mutated-v");

    expect({ stations: [motisStation], vehicles: [motisVehicle] }).toEqual(beforeMotis);
    expect({ stations: [suppStation], vehicles: [] }).toEqual(beforeSupp);
  });

  it("keeps the config receiver when resolving single and multiple adapter sources", async () => {
    const result = await orchestrateSharedMobility(bbox, {
      category: "bike",
      motisFormFactors: ["bicycle"],
      fetchMotis: async () => snapshot({ stations: [], vehicles: [] }),
      adapters: [
        {
          id: "direct",
          fetch: async () => ({
            stations: [station({ sources: ["a"] })],
            vehicles: [vehicle({ sources: ["a", "b"] })],
          }),
        },
      ],
      resolveContributors(ids) {
        return ids.map((sourceId) => ({ sourceId, name: this.category }));
      },
    });

    expect(result.stations[0]?.contributors).toEqual([{ sourceId: "a", name: "bike" }]);
    expect(result.vehicles[0]?.contributors).toEqual([
      { sourceId: "a", name: "bike" },
      { sourceId: "b", name: "bike" },
    ]);
  });

  it("memoizes resolveContributors per source set in orchestrateSharedMobility while detaching arrays", async () => {
    const resolveContributors = vi.fn((ids: readonly string[]) =>
      ids.map((sourceId) => ({ sourceId, name: `Source ${sourceId}` })),
    );

    const snap = snapshot({
      stations: [
        station({ id: "s1", nativeId: "s1", coordinates: [10.1, 50.1], sources: ["motis-a"] }),
        station({ id: "s2", nativeId: "s2", coordinates: [10.2, 50.2], sources: ["motis-a"] }),
      ],
      vehicles: [
        vehicle({ id: "v1", nativeId: "v1", sources: ["motis-a"] }),
        vehicle({ id: "v2", nativeId: "v2", sources: ["motis-a", "transitous"] }),
        vehicle({ id: "v3", nativeId: "v3", sources: ["motis-a", "transitous"] }),
      ],
    });

    const result = await orchestrateSharedMobility(bbox, {
      category: "bike",
      motisFormFactors: ["bicycle"],
      fetchMotis: async () => snap,
      adapters: [
        {
          id: "direct",
          fetch: async () => ({
            stations: [
              station({ id: "d1", nativeId: "d1", coordinates: [10.3, 50.3], sources: ["gbfs"] }),
              station({ id: "d2", nativeId: "d2", coordinates: [10.4, 50.4], sources: ["gbfs"] }),
            ],
            vehicles: [],
          }),
        },
      ],
      resolveContributors,
    });

    // Only 3 distinct source sets: ["motis-a"], ["motis-a", "transitous"], ["gbfs"]
    expect(resolveContributors).toHaveBeenCalledTimes(3);
    expect(result.stations).toHaveLength(4);
    expect(result.vehicles).toHaveLength(3);

    const firstSt = result.stations[0];
    const secondSt = result.stations[1];
    if (!firstSt || !secondSt) throw new Error("Expected stations");
    (firstSt.contributors as Array<{ sourceId: string; name: string }>).push({
      sourceId: "extra",
      name: "Extra",
    });
    expect(secondSt.contributors).toEqual([{ sourceId: "motis-a", name: "Source motis-a" }]);
  });

  it("preserves repeated references and handles cyclic graphs safely during inventory cloning", () => {
    const sharedAccessories = ["basket", "lock"];
    const cyclicExtra: Record<string, unknown> = { label: "cycle" };
    cyclicExtra.self = cyclicExtra;

    const motisStation = station({
      id: "st-cycle",
      nativeId: "st-cycle",
      vehicleTypeDetails: [
        { id: "vt-1", name: "Bike 1", available: 1, accessories: sharedAccessories },
        { id: "vt-2", name: "Bike 2", available: 2, accessories: sharedAccessories },
      ],
    }) as SharedMobilityStation & { extra?: Record<string, unknown> };
    motisStation.extra = cyclicExtra;

    const merged = mergeMotisFirstInventory({ stations: [motisStation], vehicles: [] }, []);
    const cloned = merged.stations[0] as
      | (SharedMobilityStation & { extra?: Record<string, unknown> })
      | undefined;
    expect(cloned).toBeDefined();
    if (!cloned) return;

    // Repeated references stay aliased inside the clone while detached from the input.
    const clonedAcc0 = cloned.vehicleTypeDetails?.[0]?.accessories;
    const clonedAcc1 = cloned.vehicleTypeDetails?.[1]?.accessories;
    expect(clonedAcc0).toBe(clonedAcc1);
    expect(clonedAcc0).not.toBe(sharedAccessories);

    // Cyclic reference is preserved without stack overflow and detached from the input.
    expect(cloned.extra).not.toBe(cyclicExtra);
    expect(cloned.extra?.self).toBe(cloned.extra);
  });
});
