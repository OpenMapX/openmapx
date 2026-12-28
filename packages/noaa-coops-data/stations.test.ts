import {
  createFencedMemoryCache,
  createNoopLogger,
  createPassthroughCache,
  fakeHttpClient,
  httpStatus,
} from "@openmapx/integration-framework/testing";
import { assert, expect, it } from "vitest";
import { findNearestStation, haversineKm, loadStations } from "./stations";
import type { NoaaStation } from "./types";

function createMockCacheClient() {
  const stored = new Map<string, unknown>();
  return {
    ...createPassthroughCache(),
    get: async <T>(key: string) => (stored.get(key) as T) ?? null,
    set: async <T>(key: string, value: T, _ttl: number) => {
      stored.set(key, value);
    },
  };
}

it("captures NOAA catalog receipts before caching and preserves them across caller metadata changes", async () => {
  const cache = createMockCacheClient();
  const log = createNoopLogger();
  const http = fakeHttpClient(() => ({
    stations: [{ id: "1", name: "Boston", lat: 42, lng: -71 }],
  }));
  const original = [{ sourceId: "noaa-co-ops", name: "original-notice" }];
  const first = await loadStations(http, cache, log, undefined, original);
  const [notice] = original;
  assert.isDefined(notice);
  notice.name = "replacement-notice";
  const second = await loadStations(http, cache, log, undefined, original);
  expect(second.stations[0]?.contributors).toEqual([
    { sourceId: "noaa-co-ops", name: "original-notice" },
  ]);
  expect(http.calls).toHaveLength(3);
  expect(http.calls[0]).toMatchObject({
    method: "get",
    url: "https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations.json",
    options: {
      params: { type: "tidepredictions", units: "english", application: "OpenMapX" },
      maxResponseBytes: 16 * 1024 * 1024,
    },
  });
  const station = first.stations[0];
  const receipt = station?.contributors?.[0];
  if (!station || !receipt) throw new Error("missing receipt");
  station.contributors = [{ ...receipt, name: "changed-consumer" }];
  expect(
    (await loadStations(http, cache, log, undefined, original)).stations[0]?.contributors?.[0]
      ?.name,
  ).toBe("original-notice");
});
it("captures authoritative empty and excludes raw catalogs from receipt-aware calls", async () => {
  const cache = createMockCacheClient();
  const log = createNoopLogger();
  const serving = (id: string) =>
    fakeHttpClient(() => ({ stations: [{ id, name: id, lat: 42, lng: -71 }] }));
  await loadStations(serving("raw"), cache, log);
  const http = serving("new");
  expect((await loadStations(http, cache, log, undefined, [])).stations[0]).toMatchObject({
    id: "new",
    contributors: [],
  });
  expect((await loadStations(http, cache, log)).stations[0]).toMatchObject({ id: "raw" });
});

it("keeps a catalog fetched across an admin cache clear out of the cache", async () => {
  const cache = createFencedMemoryCache();
  let release!: () => void;
  let fetching!: () => void;
  const started = new Promise<void>((resolve) => {
    fetching = resolve;
  });
  const http = fakeHttpClient(async () => {
    fetching();
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return { stations: [{ id: "1", name: "Boston", lat: 42, lng: -71 }] };
  });

  const loading = loadStations(http, cache, createNoopLogger(), ["tide-predictions"], []);
  await started;
  cache.clear();
  release();

  expect((await loading).stations.map((station) => station.id)).toEqual(["1"]);
  expect(cache.values.size).toBe(0);
});

it.each([
  ["HTTP 503", httpStatus(503)],
  ["answer without stations", { errorMsg: "Service unavailable" }],
])(
  "names a station list that failed (%s), keeps the other types and asks again",
  async (reason, failure) => {
    const warnings: string[] = [];
    const cache = createFencedMemoryCache();
    let waterLevels: unknown = failure;
    const http = fakeHttpClient((req) =>
      String((req.options as { params?: { type?: string } }).params?.type) === "waterlevels"
        ? waterLevels
        : { stations: [{ id: "1", name: "Boston", lat: 42, lng: -71 }] },
    );
    const { stations, unavailable } = await loadStations(
      http,
      cache,
      { ...createNoopLogger(), warn: (message: string) => warnings.push(message) },
      ["tide-predictions", "water-level"],
    );

    expect(stations.map((station) => station.types)).toEqual([["tide-predictions"]]);
    expect(unavailable).toEqual(["water-level"]);
    expect([...cache.ttls.values()]).toEqual([5 * 60]);
    expect(warnings).toEqual([`noaa-coops: MDAPI water-level fetch failed: ${reason}`]);

    cache.clear();
    waterLevels = { stations: [{ id: "1", name: "Boston", lat: 42, lng: -71 }] };
    const recovered = await loadStations(http, cache, createNoopLogger(), [
      "tide-predictions",
      "water-level",
    ]);
    expect(recovered.stations.map((station) => station.types)).toEqual([
      ["tide-predictions", "water-level"],
    ]);
    expect(recovered.unavailable).toEqual([]);
    expect([...cache.ttls.values()]).toEqual([7 * 24 * 60 * 60]);
  },
);

it("returns detached contributor arrays when cloning cached catalogs with shared and custom receipts", async () => {
  const cache = createMockCacheClient();
  const log = createNoopLogger();
  await cache.set(
    "stations:catalog-v2:contributors",
    {
      stations: [
        {
          id: "1",
          name: "A",
          lat: 42,
          lng: -71,
          types: ["water-level"],
          contributors: [{ sourceId: "noaa-co-ops", name: "Shared NOAA" }],
        },
        {
          id: "2",
          name: "B",
          lat: 43,
          lng: -70,
          types: ["water-level"],
          contributors: [{ sourceId: "noaa-co-ops", name: "Shared NOAA" }],
        },
        {
          id: "3",
          name: "C",
          lat: 44,
          lng: -69,
          types: ["water-level"],
          contributors: [],
        },
        {
          id: "4",
          name: "D",
          lat: 45,
          lng: -68,
          types: ["water-level"],
          contributors: [{ sourceId: "noaa-co-ops", name: "Custom NOAA" }],
        },
      ],
      unavailable: [],
    },
    3600,
  );
  const http = fakeHttpClient();
  const first = await loadStations(http, cache, log, undefined, []);
  expect(first.stations.map((s) => s.contributors)).toEqual([
    [{ sourceId: "noaa-co-ops", name: "Shared NOAA" }],
    [{ sourceId: "noaa-co-ops", name: "Shared NOAA" }],
    [],
    [{ sourceId: "noaa-co-ops", name: "Custom NOAA" }],
  ]);
  // Detached arrays: mutating one station's contributor array does not affect siblings or cache.
  const firstStation = first.stations[0];
  assert.isDefined(firstStation?.contributors);
  expect(firstStation.contributors).not.toBe(first.stations[1]?.contributors);
  (firstStation.contributors as unknown[]).push({ sourceId: "other", name: "Mutated" });
  expect(first.stations[1]?.contributors).toHaveLength(1);
  const second = await loadStations(http, cache, log, undefined, []);
  expect(second.stations[0]?.contributors).toEqual([
    { sourceId: "noaa-co-ops", name: "Shared NOAA" },
  ]);
});

it("findNearestStation matches brute-force haversine across mid-latitudes, ties, antimeridian, and poles", () => {
  const stations: NoaaStation[] = [
    { id: "tie-1", name: "Tie 1", lat: 42.01, lng: -71.0, types: ["tide-predictions"] },
    { id: "tie-2", name: "Tie 2", lat: 41.99, lng: -71.0, types: ["tide-predictions"] },
    { id: "wl", name: "WL", lat: 42.001, lng: -71.0, types: ["water-level"] },
    { id: "am-west", name: "AM W", lat: 0.0, lng: -179.99, types: ["tide-predictions"] },
    { id: "am-east", name: "AM E", lat: 0.0, lng: 179.98, types: ["tide-predictions"] },
    { id: "polar-a", name: "Polar A", lat: 89.99, lng: 170.0, types: ["tide-predictions"] },
    { id: "polar-b", name: "Polar B", lat: 89.98, lng: -10.0, types: ["tide-predictions"] },
    ...Array.from(
      { length: 200 },
      (_, i): NoaaStation => ({
        id: `s-${i}`,
        name: `S ${i}`,
        lat: -50 + ((i * 37) % 100),
        lng: -175 + ((i * 73) % 350),
        types: i % 2 === 0 ? ["tide-predictions"] : ["water-level"],
      }),
    ),
  ];

  const naiveNearest = (
    list: NoaaStation[],
    lat: number,
    lng: number,
    maxKm: number,
    requireType?: NoaaStation["types"][number],
  ) => {
    let best: { station: NoaaStation; distanceKm: number } | null = null;
    for (const s of list) {
      if (requireType && !s.types.includes(requireType)) continue;
      const distKm = haversineKm(lat, lng, s.lat, s.lng);
      if (distKm <= maxKm && (best === null || distKm < best.distanceKm)) {
        best = { station: s, distanceKm: distKm };
      }
    }
    return best;
  };

  const queries: Array<[number, number, number, NoaaStation["types"][number] | undefined]> = [
    [42.0, -71.0, 5, "tide-predictions"],
    [42.0, -71.0, 5, undefined],
    [0.0, 179.995, 5, "tide-predictions"],
    [0.0, -179.995, 5, "tide-predictions"],
    [89.995, -10.0, 5, "tide-predictions"],
    [89.995, -10.0, 0.1, "tide-predictions"],
    [25.0, -80.0, Number.POSITIVE_INFINITY, undefined],
    [25.0, -80.0, -1, undefined],
    [Number.NaN, -80.0, 10, undefined],
  ];

  for (const [lat, lng, maxKm, reqType] of queries) {
    expect(findNearestStation(stations, lat, lng, maxKm, reqType)).toEqual(
      naiveNearest(stations, lat, lng, maxKm, reqType),
    );
  }
});
