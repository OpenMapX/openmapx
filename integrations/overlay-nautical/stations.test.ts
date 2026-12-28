import { haversineKm } from "@openmapx/core";
import { describe, expect, it, vi } from "vitest";

const { fetchJson } = vi.hoisted(() => ({ fetchJson: vi.fn() }));

vi.mock("@openmapx/core", async (importActual) => {
  const actual = await importActual<typeof import("@openmapx/core")>();
  return { ...actual, fetchJson, haversineKm: vi.fn(actual.haversineKm) };
});

import {
  createFencedMemoryCache,
  createNoopLogger,
  createPassthroughCache,
  fakeHttpClient,
  httpStatus,
} from "@openmapx/integration-framework/testing";
import {
  dedupTideStations,
  iso3to2,
  loadAllTideStations,
  type MergedTideStation,
  stationsInBbox,
} from "./stations.js";

function station(over: Partial<MergedTideStation>): MergedTideStation {
  return {
    network: "noaa",
    id: "x",
    name: "X",
    lat: 0,
    lng: 0,
    types: ["water-level"],
    ...over,
  };
}

describe("iso3to2", () => {
  it.each([
    ["GBR", "GB"],
    ["DEU", "DE"],
    ["usa", "US"],
    ["DMK", "DK"],
    ["DNK", "DK"],
  ])("maps alpha-3 %s to alpha-2 %s", (a3, a2) => {
    expect(iso3to2(a3)).toBe(a2);
  });

  it("returns undefined for unknown or missing codes (no wrong guesses)", () => {
    expect(iso3to2("ZZZ")).toBeUndefined();
    expect(iso3to2(undefined)).toBeUndefined();
    expect(iso3to2("")).toBeUndefined();
  });
});

describe("stationsInBbox", () => {
  const stations = [
    station({ id: "in", lat: 50, lng: 5 }),
    station({ id: "north", lat: 60, lng: 5 }),
    station({ id: "west", lat: 50, lng: -5 }),
    station({ id: "tide", lat: 50.5, lng: 5.5, types: ["tide-predictions"] }),
    station({ id: "ioc", network: "ioc", lat: 50.2, lng: 5.2 }),
    station({ id: "southwest", lat: 45, lng: 0 }),
    station({ id: "northeast", lat: 55, lng: 10 }),
  ];
  const bbox = { west: 0, south: 45, east: 10, north: 55 };

  it("keeps only stations inside the bbox (inclusive edges)", () => {
    const ids = stationsInBbox(stations, bbox).map((s) => s.id);
    expect(ids).toEqual(["in", "tide", "ioc", "southwest", "northeast"]);
  });

  it("filters by capability type", () => {
    const ids = stationsInBbox(stations, bbox, { type: "tide-predictions" }).map((s) => s.id);
    expect(ids).toEqual(["tide"]);
  });

  it("filters by network", () => {
    const ids = stationsInBbox(stations, bbox, { network: "ioc" }).map((s) => s.id);
    expect(ids).toEqual(["ioc"]);
  });
});

describe("dedupTideStations", () => {
  it("avoids all-pairs distance checks for a geographically spread catalogue", () => {
    const spread = Array.from({ length: 1000 }, (_, i) =>
      station({ id: String(i), lat: i / 10 - 50, lng: i % 180 }),
    );
    vi.mocked(haversineKm).mockClear();
    expect(dedupTideStations(spread)).toEqual(spread);
    expect(vi.mocked(haversineKm).mock.calls.length).toBeLessThan(spread.length);
  });

  it("compares across the equator and antimeridian and keeps the original winning record", () => {
    const first = station({ id: "a", lat: -0.001, lng: 179.999 });
    const second = station({ id: "b", network: "ioc", lat: 0.001, lng: -179.999 });
    const polar = station({ id: "c", lat: 89.999, lng: 10 });
    const nearby = station({ id: "d", lat: 89.999, lng: 170 });
    const kept = dedupTideStations([second, first, polar, nearby]);
    expect(kept).toEqual([first, polar]);
    expect(kept[0]).toBe(first);
    expect(dedupTideStations([first, second], 0.1)).toEqual([first, second]);
  });

  it("drops the lower-ranked network when two stations overlap within 500m", () => {
    // NOAA (rank 0) and IOC (rank 5) ~100m apart -> keep NOAA only.
    const out = dedupTideStations([
      station({ network: "ioc", id: "i1", lat: 44.65, lng: -63.57 }),
      station({ network: "noaa", id: "n1", lat: 44.6501, lng: -63.5701 }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]?.network).toBe("noaa");
  });

  it("keeps both when they are farther apart than the dedup radius", () => {
    const out = dedupTideStations([
      station({ network: "noaa", id: "n1", lat: 44.0, lng: -63.0 }),
      station({ network: "ioc", id: "i1", lat: 45.0, lng: -64.0 }),
    ]);
    expect(out).toHaveLength(2);
  });

  it("dedups same-network duplicates by network:id", () => {
    const out = dedupTideStations([
      station({ network: "pegel", id: "dup", lat: 53.5, lng: 8.1 }),
      station({ network: "pegel", id: "dup", lat: 53.5, lng: 8.1 }),
    ]);
    expect(out).toHaveLength(1);
  });

  it("honors a custom radius", () => {
    const pair = [
      station({ network: "noaa", id: "a", lat: 10, lng: 10 }),
      station({ network: "ioc", id: "b", lat: 10.05, lng: 10 }), // ~5.5km apart
    ];
    expect(dedupTideStations(pair, 0.5)).toHaveLength(2);
    expect(dedupTideStations(pair, 10)).toHaveLength(1);
  });

  it("matches naive all-pairs dedup across clustered, antimeridian, and polar stations", () => {
    const rank: Record<MergedTideStation["network"], number> = {
      noaa: 0,
      "ca-iwls": 1,
      kartverket: 2,
      pegel: 3,
      emodnet: 4,
      ioc: 5,
    };
    const networks: MergedTideStation["network"][] = [
      "noaa",
      "ca-iwls",
      "kartverket",
      "pegel",
      "emodnet",
      "ioc",
    ];
    const input: MergedTideStation[] = [
      // Antimeridian pair (~220m apart)
      station({ network: "ioc", id: "am-ioc", lat: 0.0005, lng: -179.9995 }),
      station({ network: "noaa", id: "am-noaa", lat: -0.0005, lng: 179.9995 }),
      // Polar pair (~110m apart across opposite longitudes)
      station({ network: "emodnet", id: "pol-e", lat: 89.9995, lng: -120 }),
      station({ network: "kartverket", id: "pol-k", lat: 89.9995, lng: 60 }),
      // Same-lat distant pair (should skip haversine via lng pre-check)
      station({ network: "noaa", id: "us-40", lat: 40.0, lng: -74.0 }),
      station({ network: "ioc", id: "eu-40", lat: 40.0, lng: 14.0 }),
    ];
    // Add 300 clustered + spread multi-network stations
    for (let i = 0; i < 300; i++) {
      const net = networks[i % networks.length] ?? "noaa";
      const cluster = i % 25;
      input.push(
        station({
          network: net,
          id: `s-${i}`,
          lat: -40 + cluster * 3.5 + ((i * 13) % 7) * 0.002,
          lng: -150 + cluster * 12 + ((i * 17) % 7) * 0.002,
        }),
      );
    }

    const naiveDedup = (list: MergedTideStation[], maxKm: number) => {
      const sorted = [...list].sort((a, b) => rank[a.network] - rank[b.network]);
      const seen = new Set<string>();
      const kept: MergedTideStation[] = [];
      for (const s of sorted) {
        const key = `${s.network}:${s.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (kept.some((k) => haversineKm(s.lat, s.lng, k.lat, k.lng) <= maxKm)) continue;
        kept.push(s);
      }
      return kept;
    };

    for (const radius of [0.5, 2.0]) {
      expect(dedupTideStations(input, radius)).toEqual(naiveDedup(input, radius));
    }
  });
});

describe("loadAllTideStations", () => {
  it("normalizes each network's raw shape into MergedTideStation, filtering bad rows", async () => {
    const cache = createPassthroughCache();
    const log = createNoopLogger();

    const recent = new Date().toISOString();
    const ancient = "1990-01-01T00:00:00Z";
    fetchJson.mockImplementation(async (url: string) => {
      if (url.includes("emodnet-physics")) {
        return {
          features: [
            {
              geometry: { coordinates: [10.0, 54.0] },
              properties: { platformcode: "EMO1", last_date_observation: recent },
            },
            {
              geometry: { coordinates: [11.0, 55.0] },
              properties: { platformcode: "EMOLD", last_date_observation: ancient },
            },
          ],
        };
      }
      throw new Error(`unexpected request ${url}`);
    });
    const http = fakeHttpClient(({ method, url }) => {
      // Kartverket's XML list fails, so its network is reported unavailable.
      if (method === "getText") return httpStatus(503);
      if (url.includes("ioc-sealevelmonitoring")) {
        return [
          { Code: "abc", Location: "Active IOC", country: "GBR", Lat: 51.5, Lon: -0.1, status: 1 },
          { Code: "old", Location: "Inactive", Lat: 1, Lon: 1, status: 0 },
          { Code: "nan", Location: "Bad coords", Lat: Number.NaN, Lon: 2, status: 1 },
        ];
      }
      if (url.includes("api-iwls.dfo")) {
        return [
          {
            id: "ca-id-1",
            code: "00065",
            officialName: "Halifax",
            latitude: 44.666,
            longitude: -63.583,
            operating: true,
            timeSeries: [{ code: "wlp" }, { code: "wlo" }, { code: "wcs1" }],
          },
        ];
      }
      if (url.includes("pegelonline")) {
        return [
          {
            uuid: "uuid-1",
            shortname: "CUXHAVEN  STEUBENHOEFT",
            longname: "CUXHAVEN",
            latitude: 53.87,
            longitude: 8.72,
            water: { shortname: "ELBE" },
            timeseries: [{ characteristicValues: [{ shortname: "MThw" }] }],
          },
        ];
      }
      throw new Error(`unexpected request ${url}`);
    });

    const { stations: out, unavailable } = await loadAllTideStations(http, cache, log, "test-ua");
    expect(unavailable).toEqual(["kartverket"]);

    const iocRequest = http.calls.find(({ url }) => url.includes("ioc-sealevelmonitoring"));
    expect(iocRequest?.url).toMatch(/^https:\/\/www\.ioc-sealevelmonitoring\.org\/service\.php\?/);
    const iwlsRequest = http.calls.find(({ url }) => url.includes("api-iwls.dfo"));
    expect(iwlsRequest?.url).not.toContain("max=");

    const byNetwork = (n: MergedTideStation["network"]) => out.filter((s) => s.network === n);

    const expectedIds = {
      ioc: "ioc-sealevel",
      emodnet: "emodnet-physics",
      "ca-iwls": "dfo-iwls",
      pegel: "wsv-pegelonline",
      kartverket: "kartverket-sehavniva",
      noaa: "noaa-co-ops",
    };
    for (const station of out)
      expect(station.contributors?.map((a) => a.sourceId)).toEqual([expectedIds[station.network]]);
    // IOC: only the active, valid-coord station, with alpha-2 country.
    expect(byNetwork("ioc")).toMatchObject([
      {
        network: "ioc",
        id: "abc",
        name: "Active IOC",
        lat: 51.5,
        lng: -0.1,
        types: ["water-level"],
        country: "GB",
      },
    ]);

    // EMODnet: stale (1990) observation filtered out; coordinates are [lng,lat].
    expect(byNetwork("emodnet")).toHaveLength(1);
    expect(byNetwork("emodnet")[0]).toMatchObject({ id: "EMO1", lat: 54.0, lng: 10.0 });

    // Canada: time-series codes map to capabilities.
    expect(byNetwork("ca-iwls")[0]).toMatchObject({
      id: "ca-id-1",
      name: "Halifax",
      types: ["tide-predictions", "water-level", "currents"],
      country: "CA",
    });

    // Pegelonline: whitespace collapsed in the name.
    expect(byNetwork("pegel")[0]).toMatchObject({
      id: "uuid-1",
      name: "CUXHAVEN STEUBENHOEFT",
      country: "DE",
    });
  });

  it("reports a failed network and caches only the catalogs that answered", async () => {
    const cache = createFencedMemoryCache();
    const log = createNoopLogger();
    // Earlier versions kept an empty list for a week when a network was down.
    await cache.set("catalog:contributors-v1:pegel", []);
    fetchJson.mockImplementation(async () => ({ features: [] }));
    const http = fakeHttpClient(({ method, url }) => {
      if (method === "getText") {
        return {
          status: 200,
          headers: {},
          body: '<location name="Bergen" code="BGO" latitude="60.4" longitude="5.3" type="PERM"/>',
        };
      }
      if (url.includes("ioc-sealevelmonitoring")) return httpStatus(503);
      return [
        {
          id: "halifax",
          uuid: "kiel",
          latitude: 54.4,
          longitude: 10.2,
          water: { shortname: "OSTSEE" },
        },
      ];
    });

    const { unavailable } = await loadAllTideStations(http, cache, log, "test-ua");

    expect(unavailable).toEqual(["ioc", "emodnet"]);
    expect(cache.values.has("catalog:contributors-v3:ioc")).toBe(false);
    expect(cache.values.has("catalog:contributors-v3:emodnet")).toBe(false);
    expect(cache.values.get("catalog:contributors-v3:pegel")).toMatchObject([{ id: "kiel" }]);
  });
});
