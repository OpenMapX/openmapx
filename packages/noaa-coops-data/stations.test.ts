import {
  createFencedMemoryCache,
  createNoopLogger,
  createPassthroughCache,
  fakeHttpClient,
  httpStatus,
} from "@openmapx/integration-framework/testing";
import { assert, expect, it } from "vitest";
import { loadStations } from "./stations";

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
