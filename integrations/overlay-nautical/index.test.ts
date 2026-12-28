import { setOsmQueryEngineState } from "@openmapx/core/utils/platform-endpoints";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { overpassQuery, loadStations } = vi.hoisted(() => ({
  overpassQuery: vi.fn(),
  loadStations: vi.fn(),
}));

vi.mock("@openmapx/core", async (importActual) => {
  const actual = await importActual<typeof import("@openmapx/core")>();
  return { ...actual, overpassQuery };
});

vi.mock("@openmapx/noaa-coops-data", () => ({ loadStations }));

import { serializeContributors } from "@openmapx/integration-framework";
import {
  createFencedMemoryCache,
  createMockIntegrationContext,
  createRecordingReply,
  fakeHttpClient,
  httpStatus,
  type MockIntegrationContext,
  nth,
  routeRequest,
} from "@openmapx/integration-framework/testing";
import { OPENSTREETMAP_ATTRIBUTION } from "@openmapx/mobility-core/attribution";
import { harborFacilities, harborType } from "./harbors";
import { setup } from "./index.js";
import { buildHarborFacilitiesQuery, buildHarborsQuery } from "./query";

const noaaCatalog = (stations: unknown[]) => ({ stations, unavailable: [] });

describe("harborType", () => {
  it.each([
    [{ leisure: "marina", "seamark:type": "harbour" }, "marina"],
    [{ "seamark:type": "harbour", "seamark:harbour:category": "marina_no_facilities" }, "marina"],
    [{ "seamark:type": "harbour", "seamark:harbour:category": "fishing; marina" }, "marina"],
    [{ "seamark:type": "harbour", "seamark:harbour:category": "fishing" }, "fishing"],
    [{ "seamark:type": "anchorage" }, "anchorage"],
    [{ industrial: "port" }, "harbour"],
  ])("tells the kind of %o", (tags, type) => {
    expect(harborType(tags)).toBe(type);
  });
});

describe("harborFacilities", () => {
  const facilities = (...tags: Array<Record<string, string>>) =>
    harborFacilities({
      elements: tags.map((t, id) => ({ type: "node", id, lat: 54, lon: 10, tags: t })),
    });

  it("lists each kind once, the most wanted first", () => {
    const category = "seamark:small_craft_facility:category";
    expect(
      facilities(
        { leisure: "slipway" },
        { [category]: "toilets;showers; laundrette" },
        { [category]: "slipway" },
        { [category]: "visitor_berth" },
      ),
    ).toEqual(["guestBerth", "toilets", "showers", "laundry", "slipway"]);
  });

  it("reads what the marina itself offers", () => {
    expect(
      facilities({
        leisure: "marina",
        drinking_water: "yes",
        power_supply: "yes",
        sanitary_dump_station: "customers",
        toilets: "no",
      }),
    ).toEqual(["water", "electricity", "sewage"]);
  });

  it("leaves out what it cannot name", () => {
    expect(facilities({ "seamark:small_craft_facility:category": "post_box" }, {})).toEqual([]);
  });
});

describe("buildHarborFacilitiesQuery", () => {
  it("asks for the harbour itself, however it is mapped, and what is around it", () => {
    const query = buildHarborFacilitiesQuery(54.4, 10.2);
    const area = { south: 54, west: 10, north: 55, east: 11 };
    const harbours = [...buildHarborsQuery(area).matchAll(/nwr(\[.*\])\(/g)].map(([, tag]) => tag);
    expect(harbours).toHaveLength(4);
    for (const tag of harbours) expect(query).toContain(`nwr${tag}(around:500,54.4,10.2);`);
    expect(query).toContain('["seamark:type"~"^(small_craft_facility|bunker_station)$"]');
    // These may be one of several values.
    expect(query).toContain('["craft"~"boatbuilder|sailmaker"]');
  });
});

describe("nautical routes", () => {
  let ctx: MockIntegrationContext;
  let mockFetch: ReturnType<typeof vi.fn>;

  function getRoute(path: string) {
    const route = ctx.registered.routes.find((r) => r.path === path);
    if (!route) throw new Error(`route ${path} not registered`);
    return (
      request: Parameters<typeof route.handler>[0],
      reply: Parameters<typeof route.handler>[1],
    ) => route.handler(request, reply);
  }

  const makeReply = createRecordingReply;

  beforeEach(() => {
    loadStations.mockReset();
    mockFetch = vi.fn();
    vi.stubGlobal("fetch", mockFetch);
    ctx = createMockIntegrationContext();
    setup(ctx);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("/harbors", () => {
    const kiel = { west: "10", south: "54.25", east: "10.5", north: "54.75" };
    const read = async (query: Record<string, string> = kiel) => {
      const { reply, result } = makeReply();
      await getRoute("/harbors")(routeRequest({ query }), reply);
      return result;
    };

    beforeEach(() => {
      overpassQuery.mockReset();
      ctx = createMockIntegrationContext({ cache: createFencedMemoryCache() });
      setup(ctx);
    });

    it("answers the OpenStreetMap harbours of the area, and keeps them", async () => {
      overpassQuery.mockResolvedValue({
        contributors: [OPENSTREETMAP_ATTRIBUTION],
        elements: [
          {
            type: "way",
            id: 1,
            center: { lat: 54.36, lon: 10.15 },
            tags: { leisure: "marina", name: "Sporthafen Reventlou" },
          },
          { type: "node", id: 2, lat: 54.41, lon: 10.2, tags: { "seamark:type": "anchorage" } },
          {
            type: "node",
            id: 3,
            lat: 54.42,
            lon: 10.17,
            tags: { harbour: "yes", "seamark:name": "Stickenhörn" },
          },
        ],
      });

      const { body } = await read();
      await read();

      const _mapAttributions = serializeContributors([OPENSTREETMAP_ATTRIBUTION]);
      expect(body).toEqual({
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [10.15, 54.36] },
            properties: {
              id: "way/1",
              type: "marina",
              name: "Sporthafen Reventlou",
              _mapAttributions,
            },
          },
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [10.2, 54.41] },
            properties: { id: "node/2", type: "anchorage", _mapAttributions },
          },
          {
            type: "Feature",
            geometry: { type: "Point", coordinates: [10.17, 54.42] },
            properties: { id: "node/3", type: "harbour", name: "Stickenhörn", _mapAttributions },
          },
        ],
      });
      expect(overpassQuery).toHaveBeenCalledTimes(1);
      expect(overpassQuery).toHaveBeenCalledWith(
        expect.stringContaining("(54.2,10,54.8,10.5)"),
        expect.objectContaining({
          localOnly: true,
          area: { west: 10, south: 54.2, east: 10.5, north: 54.8 },
        }),
      );
    });

    it("asks for whole boxes, so a small pan finds a complete answer", async () => {
      overpassQuery.mockResolvedValue({ elements: [] });
      await read({ west: "10.02", south: "54.31", east: "10.38", north: "54.52" });
      await read({ west: "10.01", south: "54.32", east: "10.37", north: "54.53" });
      expect(overpassQuery).toHaveBeenCalledTimes(1);
      expect(overpassQuery.mock.calls[0]?.[1]).toMatchObject({
        area: { west: 10, south: 54.3, east: 10.4, north: 54.6 },
      });
    });

    it("answers 502 to a failed or cut short query, and asks again", async () => {
      overpassQuery.mockRejectedValueOnce(new Error("no engine"));
      overpassQuery.mockResolvedValueOnce({ elements: [], remark: "runtime error: timed out" });
      overpassQuery.mockResolvedValueOnce({ elements: [] });
      expect((await read()).status).toBe(502);
      expect((await read()).status).toBe(502);
      expect((await read()).body).toEqual({ type: "FeatureCollection", features: [] });
    });

    it("says that the engine's data ends within the area, and does not keep the answer", async () => {
      overpassQuery.mockResolvedValue({ elements: [], partial: "area" });
      expect((await read()).body).toMatchObject({ partial: true });
      await read();
      expect(overpassQuery).toHaveBeenCalledTimes(2);
    });

    it("rejects an area without numbers", async () => {
      expect((await read({ ...kiel, west: "x" })).status).toBe(400);
    });
  });

  describe("/stations", () => {
    it("preserves an explicit empty NOAA catalog receipt during normalization", async () => {
      loadStations.mockResolvedValue(
        noaaCatalog([
          {
            id: "empty",
            name: "Boston",
            lat: 42,
            lng: -71,
            types: ["water-level"],
            contributors: [],
          },
        ]),
      );
      mockFetch.mockResolvedValue({ ok: false, status: 503 } as Response);
      const { reply, result } = makeReply();
      await getRoute("/stations")(
        routeRequest({ query: { west: "-72", south: "41", east: "-70", north: "43" } }),
        reply,
      );
      const body = result.body as { features: { properties: { _mapAttributions: string } }[] };
      expect(JSON.parse(nth(body.features, 0).properties._mapAttributions)).toEqual([]);
    });

    it("assembles merged GeoJSON with [lng,lat] order, primaryType ranking and capability flags", async () => {
      // NOAA loader returns a tide+water station; non-NOAA loaders return nothing.
      loadStations.mockResolvedValue(
        noaaCatalog([
          {
            id: "8443970",
            contributors: [{ sourceId: "noaa-co-ops", name: "Original NOAA notice" }],
            name: "Boston",
            lat: 42.3539,
            lng: -71.0503,
            types: ["tide-predictions", "water-level"],
          },
          {
            id: "cur1",
            name: "Current Station",
            lat: 42.0,
            lng: -71.0,
            types: ["currents"],
          },
        ]),
      );
      mockFetch.mockResolvedValue({ ok: false, status: 503 } as Response);

      const { reply, result } = makeReply();
      await getRoute("/stations")(
        routeRequest({ query: { west: "-72", south: "41", east: "-70", north: "43" } }),
        reply,
      );

      const body = result.body as {
        type: string;
        features: Array<{
          geometry: { type: string; coordinates: [number, number] };
          properties: Record<string, unknown>;
        }>;
      };
      expect(body.type).toBe("FeatureCollection");
      const boston = body.features.find((f) => f.properties.id === "8443970");
      expect(boston).toBeDefined();
      // [lng, lat] order.
      expect(
        JSON.parse(String(boston?.properties._mapAttributions)).map(
          (a: { sourceId: string }) => a.sourceId,
        ),
      ).toEqual(["noaa-co-ops"]);
      expect(boston?.geometry.coordinates).toEqual([-71.0503, 42.3539]);
      expect(boston?.properties).toMatchObject({
        network: "noaa",
        name: "Boston",
        country: "US",
        // tide-predictions outranks water-level -> primaryType + rank 0.
        primaryType: "tide-predictions",
        hasTide: true,
        hasWaterLevel: true,
        hasCurrents: false,
        rank: 0,
      });

      const current = body.features.find((f) => f.properties.id === "cur1");
      expect(current?.properties).toMatchObject({
        primaryType: "currents",
        hasCurrents: true,
        rank: 2,
      });
    });

    it("rejects an out-of-range latitude with 400", async () => {
      const { reply, result } = makeReply();
      await getRoute("/stations")(
        routeRequest({ query: { west: "-72", south: "-100", east: "-70", north: "43" } }),
        reply,
      );
      expect(result.status).toBe(400);
    });

    it("applies the type filter so only matching-capability stations render", async () => {
      loadStations.mockResolvedValue(
        noaaCatalog([
          { id: "tide-only", name: "T", lat: 42.0, lng: -71.0, types: ["tide-predictions"] },
          { id: "wl-only", name: "W", lat: 42.1, lng: -71.1, types: ["water-level"] },
        ]),
      );
      mockFetch.mockResolvedValue({ ok: false, status: 503 } as Response);

      const { reply, result } = makeReply();
      await getRoute("/stations")(
        routeRequest({
          query: { west: "-72", south: "41", east: "-70", north: "43", types: "tide-predictions" },
        }),
        reply,
      );

      const body = result.body as { features: Array<{ properties: { id: string } }> };
      expect(body.features.map((f) => f.properties.id)).toEqual(["tide-only"]);
    });

    it("drops a station without any capability, which has no type to draw", async () => {
      const cache = createFencedMemoryCache();
      cache.values.set("catalog:contributors-v3:ioc", [
        { network: "ioc", id: "no-types", name: "Empty", lat: 42.2, lng: -71.2, types: [] },
        {
          network: "ioc",
          id: "with-types",
          name: "Gauge",
          lat: 42.4,
          lng: -71.4,
          types: ["water-level"],
        },
      ]);
      ctx = createMockIntegrationContext({ cache });
      setup(ctx);
      loadStations.mockResolvedValue(noaaCatalog([]));
      mockFetch.mockResolvedValue({ ok: false, status: 503 } as Response);

      const { reply, result } = makeReply();
      await getRoute("/stations")(
        routeRequest({ query: { west: "-72", south: "41", east: "-70", north: "43" } }),
        reply,
      );

      const body = result.body as { features: Array<{ properties: { id: string } }> };
      expect(body.features.map((f) => f.properties.id)).toEqual(["with-types"]);
    });

    it("keeps a merge missing a network for a minute only, then caches the recovered one", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const cache = createFencedMemoryCache();
      let iwls: unknown = httpStatus(503);
      const http = fakeHttpClient(({ method, url }) => {
        if (method === "getText") {
          return {
            status: 200,
            headers: {},
            body: '<location name="Bergen" code="BGO" latitude="60.4" longitude="5.3" type="PERM"/>',
          };
        }
        if (url.includes("api-iwls.dfo")) return iwls;
        return url.includes("ioc-sealevelmonitoring")
          ? [{ Code: "bres", Location: "Brest", Lat: 48.4, Lon: -4.5, status: 1 }]
          : [
              {
                uuid: "p-1",
                shortname: "Kiel",
                latitude: 54.4,
                longitude: 10.2,
                water: { shortname: "OSTSEE" },
              },
            ];
      });
      ctx = createMockIntegrationContext({ cache, http });
      setup(ctx);
      loadStations.mockResolvedValue(
        noaaCatalog([
          { id: "8443970", name: "Boston", lat: 42.3539, lng: -71.0503, types: ["water-level"] },
        ]),
      );
      const query = { west: "-72", south: "41", east: "-70", north: "43" };
      const request = async () => {
        const { reply, result } = makeReply();
        await getRoute("/stations")(routeRequest({ query }), reply);
        return result as {
          status: number;
          headers: Record<string, string>;
          body: { features: Array<{ properties: { id: string } }>; partial?: boolean };
        };
      };
      const iwlsRequests = () => http.calls.filter(({ url }) => url.includes("api-iwls.dfo"));
      const stationKeys = () => [...cache.values.keys()].filter((k) => k.startsWith("stations:"));

      const first = await request();

      expect(first.status).toBe(200);
      expect(first.body.features.map((f) => f.properties.id)).toContain("8443970");
      expect(first.body.partial).toBe(true);
      expect(first.headers["cache-control"]).toBe("no-store");
      expect(stationKeys()).toEqual([]);

      const again = await request();
      expect(again.body.partial).toBe(true);
      expect(again.headers["cache-control"]).toBe("no-store");
      expect(iwlsRequests()).toHaveLength(1);

      iwls = [
        {
          id: "ca-1",
          code: "00001",
          officialName: "Recovered",
          latitude: 42.5,
          longitude: -71.5,
          operating: true,
          timeSeries: [{ code: "wlo" }],
        },
      ];

      vi.setSystemTime(Date.now() + 60_000);
      const second = await request();

      expect(second.body.features.map((f) => f.properties.id)).toContain("ca-1");
      expect(second.body.partial).toBeUndefined();
      const keys = stationKeys();
      expect(keys).toHaveLength(1);
      expect(keys[0]).toMatch(/^stations:bbox-merged-contributors-v3/);
      expect(cache.ttls.get(nth(keys, 0))).toBe(7 * 24 * 60 * 60);
    });

    it("prefers a complete stored answer to a catalog that misses a network", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const cache = createFencedMemoryCache();
      const http = fakeHttpClient(() => httpStatus(503));
      for (const network of ["ioc", "ca-iwls", "kartverket", "pegel"])
        cache.values.set(`catalog:contributors-v3:${network}`, []);
      ctx = createMockIntegrationContext({ cache, http });
      setup(ctx);
      const boston = { id: "b", name: "Boston", lat: 42, lng: -71, types: ["water-level"] };
      loadStations.mockResolvedValueOnce(noaaCatalog([boston]));
      const request = async (west: string) => {
        const { reply, result } = makeReply();
        const query = { west, south: "41", east: "-70", north: "43" };
        await getRoute("/stations")(routeRequest({ query }), reply);
        return result.body as { features: unknown[]; partial?: boolean };
      };

      expect((await request("-72")).features).toHaveLength(1);
      vi.setSystemTime(Date.now() + 15 * 60_000);
      loadStations.mockResolvedValue({ stations: [], unavailable: ["water-level"] });
      expect(await request("-73")).toMatchObject({ features: [], partial: true });

      const stored = await request("-72");
      expect(stored.features).toHaveLength(1);
      expect(stored.partial).toBeUndefined();
    });

    it("reuses the warm generation-scoped catalog across distinct bboxes and clears it on shutdown and invalidation", async () => {
      const cache = createFencedMemoryCache();
      let invalidateListener: ((event: { available: boolean }) => void) | undefined;
      const cacheWithInvalidate = {
        ...cache,
        onInvalidate(listener: (event: { available: boolean }) => void) {
          invalidateListener = listener;
          listener({ available: true });
          return () => {
            invalidateListener = undefined;
          };
        },
      };
      const shutdownCallbacks: Array<() => Promise<void>> = [];
      const http = fakeHttpClient(({ method, url }) => {
        if (method === "getText") {
          return {
            status: 200,
            headers: {},
            body: '<location name="Bergen" code="BGO" latitude="60.4" longitude="5.3" type="PERM"/>',
          };
        }
        if (url.includes("api-iwls.dfo")) {
          return [
            {
              id: "ca-1",
              code: "00001",
              officialName: "Halifax",
              latitude: 44.65,
              longitude: -63.57,
              operating: true,
              timeSeries: [{ code: "wlo" }],
            },
          ];
        }
        if (url.includes("ioc-sealevelmonitoring")) {
          return [{ Code: "bres", Location: "Brest", Lat: 48.4, Lon: -4.5, status: 1 }];
        }
        return [
          {
            uuid: "p-1",
            shortname: "Kiel",
            latitude: 54.4,
            longitude: 10.2,
            water: { shortname: "OSTSEE" },
          },
        ];
      });
      loadStations.mockResolvedValue(
        noaaCatalog([
          { id: "n-1", name: "Boston", lat: 42.35, lng: -71.05, types: ["tide-predictions"] },
          { id: "n-2", name: "Seattle", lat: 47.6, lng: -122.33, types: ["water-level"] },
        ]),
      );

      ctx = createMockIntegrationContext({ cache: cacheWithInvalidate, http });
      ctx.onShutdown = (cb) => {
        shutdownCallbacks.push(cb);
      };
      setup(ctx);

      const queryStations = async (query: Record<string, string>) => {
        const { reply, result } = makeReply();
        await getRoute("/stations")(routeRequest({ query }), reply);
        return result as {
          status: number;
          headers: Record<string, string>;
          body: { features: Array<{ properties: { id: string; network: string } }> };
        };
      };

      // Pan 1 (cold): loads all 5 catalogs once and caches the merged index.
      const pan1 = await queryStations({ west: "-72", south: "41", east: "-70", north: "43" });
      expect(pan1.body.features.map((f) => f.properties.id)).toEqual(["n-1"]);
      expect(loadStations).toHaveBeenCalledTimes(1);

      // Pan 2 & Pan 3 (warm, distinct bboxes): zero additional catalog loads.
      const pan2 = await queryStations({ west: "-123", south: "47", east: "-121", north: "48" });
      expect(pan2.body.features.map((f) => f.properties.id)).toEqual(["n-2"]);
      const pan3 = await queryStations({ west: "4", south: "59", east: "6", north: "61" });
      expect(pan3.body.features.map((f) => f.properties.id)).toEqual(["BGO"]);
      expect(pan3.headers["cache-control"]).toBe("public, max-age=3600");
      expect(loadStations).toHaveBeenCalledTimes(1);

      // Admin invalidation clears the in-memory catalog; next pan reloads.
      invalidateListener?.({ available: true });
      const afterInvalidate = await queryStations({
        west: "9",
        south: "54",
        east: "11",
        north: "55",
      });
      expect(afterInvalidate.body.features.map((f) => f.properties.id)).toEqual(["p-1"]);
      expect(loadStations).toHaveBeenCalledTimes(2);

      // Shutdown clears the in-memory catalog and unsubscribes.
      for (const cb of shutdownCallbacks) await cb();
      expect(invalidateListener).toBeUndefined();
      const afterShutdown = await queryStations({
        west: "-5",
        south: "48",
        east: "-4",
        north: "49",
      });
      expect(afterShutdown.body.features.map((f) => f.properties.id)).toEqual(["bres"]);
      expect(loadStations).toHaveBeenCalledTimes(3);
    });

    it("coalesces concurrent cold /stations requests via singleflight", async () => {
      const cache = createFencedMemoryCache();
      let releaseNoaa!: () => void;
      const noaaGate = new Promise<void>((resolve) => {
        releaseNoaa = resolve;
      });
      loadStations.mockImplementation(async () => {
        await noaaGate;
        return noaaCatalog([
          { id: "east", name: "Boston", lat: 42.35, lng: -71.05, types: ["tide-predictions"] },
          { id: "west", name: "Seattle", lat: 47.6, lng: -122.33, types: ["water-level"] },
        ]);
      });
      const http = fakeHttpClient(({ method, url }) => {
        if (method === "getText") {
          return {
            status: 200,
            headers: {},
            body: '<location name="Bergen" code="BGO" latitude="60.4" longitude="5.3" type="PERM"/>',
          };
        }
        if (url.includes("api-iwls.dfo")) {
          return [
            {
              id: "ca-1",
              code: "00001",
              officialName: "Halifax",
              latitude: 44.65,
              longitude: -63.57,
              operating: true,
              timeSeries: [{ code: "wlo" }],
            },
          ];
        }
        if (url.includes("ioc-sealevelmonitoring")) {
          return [{ Code: "bres", Location: "Brest", Lat: 48.4, Lon: -4.5, status: 1 }];
        }
        return [
          {
            uuid: "p-1",
            shortname: "Kiel",
            latitude: 54.4,
            longitude: 10.2,
            water: { shortname: "OSTSEE" },
          },
        ];
      });

      ctx = createMockIntegrationContext({ cache, http });
      setup(ctx);

      const call = async (query: Record<string, string>) => {
        const { reply, result } = makeReply();
        await getRoute("/stations")(routeRequest({ query }), reply);
        return result.body as { features: Array<{ properties: { id: string } }> };
      };

      const pending = Promise.all([
        call({ west: "-72", south: "41", east: "-70", north: "43" }),
        call({ west: "-123", south: "47", east: "-121", north: "48" }),
        call({ west: "4", south: "59", east: "6", north: "61" }),
        call({ west: "-64", south: "44", east: "-63", north: "45" }),
        call({ west: "9", south: "54", east: "11", north: "55" }),
      ]);
      releaseNoaa();
      const results = await pending;

      expect(results.map((r) => r.features.map((f) => f.properties.id))).toEqual([
        ["east"],
        ["west"],
        ["BGO"],
        ["ca-1"],
        ["p-1"],
      ]);
      expect(loadStations).toHaveBeenCalledTimes(1);
      expect(http.calls).toHaveLength(4);
    });

    it("preserves exact NETWORK_RANK ordering, 3000-feature cap, custom receipts, and antimeridian/polar behavior", async () => {
      const cache = createFencedMemoryCache();
      // Build 3,100 stations across networks with custom receipts on selected stations.
      const noaaList = Array.from({ length: 1600 }, (_, i) => ({
        id: `n-${i}`,
        name: `NOAA ${i}`,
        lat: 10 + (i % 40) * 0.5,
        lng: -100 + Math.floor(i / 40) * 0.5,
        types: ["tide-predictions" as const],
        contributors:
          i === 0
            ? []
            : i === 1
              ? [{ sourceId: "noaa-co-ops", name: "Custom NOAA Notice" }]
              : [{ sourceId: "noaa-co-ops", name: "Standard NOAA" }],
      }));
      const iocList = Array.from({ length: 1600 }, (_, i) => ({
        network: "ioc" as const,
        id: `ioc-${i}`,
        name: `IOC ${i}`,
        lat: 10.25 + (i % 40) * 0.5,
        lng: -99.75 + Math.floor(i / 40) * 0.5,
        types: ["water-level" as const],
        contributors: [{ sourceId: "ioc-sealevel", name: "IOC" }],
      }));
      cache.values.set("catalog:contributors-v3:ioc", iocList);
      cache.values.set("catalog:contributors-v3:ca-iwls", []);
      cache.values.set("catalog:contributors-v3:kartverket", [
        {
          network: "kartverket",
          id: "polar",
          name: "Svalbard",
          lat: 89.9,
          lng: 15.0,
          types: ["water-level"],
          contributors: [{ sourceId: "kartverket-sehavniva", name: "Kartverket" }],
        },
      ]);
      cache.values.set("catalog:contributors-v3:pegel", []);

      loadStations.mockResolvedValue(noaaCatalog(noaaList));
      ctx = createMockIntegrationContext({ cache });
      setup(ctx);

      const query = async (q: Record<string, string>) => {
        const { reply, result } = makeReply();
        await getRoute("/stations")(routeRequest({ query: q }), reply);
        return result.body as {
          features: Array<{
            properties: { id: string; network: string; _mapAttributions: string };
          }>;
        };
      };

      // Global bbox hits MAX_FEATURES = 3000 with exact NETWORK_RANK order:
      // all 1,600 NOAA first, then 1 Kartverket, then first 1,399 IOC.
      const global = await query({ west: "-180", south: "-90", east: "180", north: "90" });
      expect(global.features).toHaveLength(3000);
      expect(nth(global.features, 0).properties.id).toBe("n-0");
      expect(JSON.parse(nth(global.features, 0).properties._mapAttributions)).toEqual([]);
      expect(nth(global.features, 1).properties.id).toBe("n-1");
      expect(JSON.parse(nth(global.features, 1).properties._mapAttributions)).toEqual([
        { sourceId: "noaa-co-ops", name: "Custom NOAA Notice" },
      ]);
      expect(global.features[1599]?.properties.id).toBe("n-1599");
      expect(global.features[1600]?.properties.id).toBe("polar");
      expect(global.features[1601]?.properties.id).toBe("ioc-0");
      expect(global.features[2999]?.properties.id).toBe("ioc-1398");

      // Polar bbox finds the polar station from the warm spatial index.
      const polar = await query({ west: "10", south: "89", east: "20", north: "90" });
      expect(polar.features.map((f) => f.properties.id)).toEqual(["polar"]);

      // Antimeridian-inverted bbox (west > east) matches stationsInBbox behavior (empty).
      const inverted = await query({ west: "170", south: "-90", east: "-170", north: "90" });
      expect(inverted.features).toEqual([]);
      expect(loadStations).toHaveBeenCalledTimes(1);
    });
  });
});

describe("/harbor-facilities", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    setOsmQueryEngineState(null);
  });

  const facilitiesKey = "harbor:facilities-v2:53.55,9.95";

  function harborReader() {
    setOsmQueryEngineState({
      selectionVerified: true,
      engines: [{ serviceId: "overpass", url: "https://overpass.test" }],
      allowPublicOverpass: false,
    });
    const cache = createFencedMemoryCache();
    const ctx = createMockIntegrationContext({ cache });
    setup(ctx);
    const route = ctx.registered.routes.find((r) => r.path === "/harbor-facilities");
    if (!route) throw new Error("route /harbor-facilities not registered");
    const read = async (lat = "53.55") => {
      const { reply, result } = createRecordingReply();
      await route.handler(routeRequest({ query: { lat, lng: "9.95" } }), reply);
      const body = result.body as { facilities: unknown[]; contributors: unknown[] };
      return { ...body, cacheControl: result.headers["cache-control"] };
    };
    return { cache, read };
  }

  beforeEach(() => {
    setOsmQueryEngineState({
      selectionVerified: true,
      engines: [{ serviceId: "overpass", url: "https://overpass.test" }],
      allowPublicOverpass: false,
    });
    overpassQuery.mockReset();
  });

  it("leaves an unverified empty selection uncached until absence is confirmed", async () => {
    const { cache, read } = harborReader();
    setOsmQueryEngineState({ selectionVerified: false, engines: [], allowPublicOverpass: true });
    expect(await read()).toMatchObject({ facilities: [] });
    expect(cache.values.size).toBe(0);
    setOsmQueryEngineState({ selectionVerified: true, engines: [], allowPublicOverpass: true });
    expect(await read()).toMatchObject({ facilities: [] });
    expect(cache.ttls.get(facilitiesKey)).toBe(24 * 60 * 60);
    expect(overpassQuery).not.toHaveBeenCalled();
  });

  it("does not cache facilities after an Overpass failure, and serves recovered facilities next", async () => {
    overpassQuery.mockRejectedValueOnce(new Error("no answer"));
    overpassQuery.mockResolvedValueOnce({
      elements: [{ type: "node", id: 7, lat: 53.5501, lon: 9.9501, tags: { waterway: "fuel" } }],
    });
    const { cache, read } = harborReader();

    const first = await read();

    expect(first.facilities).toEqual([]);
    expect(cache.values.size).toBe(0);

    const second = await read();

    expect(second.facilities).toEqual(["fuel"]);
    expect(overpassQuery).toHaveBeenCalledTimes(2);
    expect(cache.ttls.get(facilitiesKey)).toBe(24 * 60 * 60);
  });

  it.each([
    [0, []],
    [1, [{ type: "node", id: 7, lat: 53.5501, lon: 9.9501, tags: { waterway: "fuel" } }]],
  ])("does not keep an answer for half of the area with %i facilities", async (count, elements) => {
    overpassQuery.mockResolvedValue({ elements, partial: "area" });
    const { cache, read } = harborReader();

    const answer = await read();

    expect(answer.facilities).toHaveLength(count);
    expect(answer.cacheControl).toBe("no-store");
    expect(cache.values.size).toBe(0);
  });

  it("treats an Overpass remark as a failed lookup", async () => {
    overpassQuery.mockResolvedValue({
      elements: [],
      remark: 'runtime error: Query timed out in "query" at line 3 after 16 seconds.',
    });
    const { cache, read } = harborReader();

    await read();

    expect(cache.values.size).toBe(0);
  });

  it("caches a genuine empty facilities answer", async () => {
    overpassQuery.mockResolvedValue({ elements: [] });
    const { cache, read } = harborReader();

    await read();

    expect(cache.values.get(facilitiesKey)).toEqual([]);
  });

  it("credits OpenStreetMap and shares one lookup between close positions", async () => {
    overpassQuery.mockResolvedValue({
      elements: [{ type: "node", id: 7, lat: 53.5501, lon: 9.9501, tags: { waterway: "fuel" } }],
    });
    const { read } = harborReader();

    const first = await read();

    expect(first.facilities).toEqual(["fuel"]);
    expect(first.contributors).toMatchObject([{ sourceId: "openstreetmap" }]);
    expect(await read("53.55001")).toEqual(first);
    expect(overpassQuery).toHaveBeenCalledTimes(1);
  });
});

describe("nautical tile routes", () => {
  const PNG = new Uint8Array([137, 80, 78, 71]);
  const png = (contentType?: string) => ({
    status: 200,
    headers: contentType ? { "content-type": contentType } : {},
    stream: new Blob([PNG]).stream(),
  });

  function tiles(responder: Parameters<typeof fakeHttpClient>[0], config = {}) {
    const http = fakeHttpClient(responder);
    const cache = createFencedMemoryCache();
    const ctx = createMockIntegrationContext({ http, cache, config });
    setup(ctx);
    const call = async (path: string, params: Record<string, string>) => {
      const route = ctx.registered.routes.find((r) => r.path === path);
      if (!route) throw new Error(`route ${path} not registered`);
      const { reply, result } = createRecordingReply();
      await route.handler(
        { query: {}, params, body: undefined, clientKey: "c", headers: {} },
        reply,
      );
      return { result, route };
    };
    return { http, cache, call };
  }

  it.each([
    ["/seamark/:z/:x/:y", "seamark:5:16:10"],
    ["/depth/contour/:z/:x/:y", "depth:contour:5:16:10"],
    ["/depth/relief/:z/:x/:y", "depth:relief:5:16:10"],
    ["/noaa/:z/:x/:y", "noaa:5:16:10"],
    ["/charts/no/:z/:x/:y", "charts:no:5:16:10"],
  ])("%s buffers the tile under its cache key on the tile tier", async (path, key) => {
    const { http, cache, call } = tiles(() => png("image/png"));

    const first = await call(path, { z: "5", x: "16", y: "10.png" });
    const second = await call(path, { z: "5", x: "16", y: "10" });

    expect(first.route.options?.rateLimitTier).toBe("tile");
    for (const { result } of [first, second]) {
      expect(result.status).toBe(200);
      expect(result.contentType).toBe("image/png");
      expect(result.headers["cross-origin-resource-policy"]).toBe("cross-origin");
      expect([...(result.body as Buffer)]).toEqual([...PNG]);
    }
    expect(http.calls).toHaveLength(1);
    expect(http.calls[0]?.method).toBe("getStream");
    expect(await cache.get(key)).toEqual({
      data: Buffer.from(PNG).toString("base64"),
      contentType: "image/png",
    });
  });

  it("requests seamark tiles from the configured base and WMS tiles with the tile's bbox", async () => {
    const { http, call } = tiles(() => png(), {
      seamarkTileBase: "https://seamark.example/",
    });

    await call("/seamark/:z/:x/:y", { z: "1", x: "1", y: "0" });
    await call("/depth/relief/:z/:x/:y", { z: "1", x: "1", y: "0" });

    expect(http.calls[0]?.url).toBe("https://seamark.example/1/1/0.png");
    const relief = new URL(http.calls[1]?.url ?? "");
    expect(relief.searchParams.get("crs")).toBe("EPSG:3857");
    expect(relief.searchParams.get("format")).toBe("image/jpeg");
    expect(relief.searchParams.get("transparent")).toBeNull();
    const [minX, minY, maxX, maxY] = (relief.searchParams.get("bbox") ?? "").split(",").map(Number);
    expect(minX).toBe(0);
    expect(minY).toBeCloseTo(0, 6);
    expect(maxX).toBeCloseTo(20_037_508.34, 1);
    expect(maxY).toBeCloseTo(20_037_508.34, 1);
  });

  it.each([
    ["x beyond the zoom grid", { z: "2", x: "4", y: "0" }],
    ["a zoom above 22", { z: "23", x: "0", y: "0" }],
    ["a fractional coordinate", { z: "2", x: "1.5", y: "0" }],
  ])("refuses %s without an upstream request", async (_label, params) => {
    const { http, call } = tiles(() => png());
    expect((await call("/seamark/:z/:x/:y", params)).result.status).toBe(400);
    expect(http.calls).toHaveLength(0);
  });

  it("answers 502 for an upstream failure without caching it", async () => {
    const { http, cache, call } = tiles(() => httpStatus(503));
    expect((await call("/noaa/:z/:x/:y", { z: "1", x: "0", y: "0" })).result.status).toBe(502);
    expect(await cache.get("noaa:1:0:0")).toBeNull();
    expect(http.calls).toHaveLength(1);
  });
});
