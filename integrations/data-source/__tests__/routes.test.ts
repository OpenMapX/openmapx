import type { DataSourceDetail, DataSourceResult } from "@openmapx/core";
import type {
  CacheClient,
  HostIntegrationContext,
  MobilityDataSourceProvider,
} from "@openmapx/integration-framework";
import { createSharedMobilityProvider } from "@openmapx/integration-framework/shared-mobility-provider";
import {
  createMockIntegrationContext,
  fakeHttpClient,
  httpStatus,
  nth,
  routeRequest,
} from "@openmapx/integration-framework/testing";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { setup } from "../index.js";
import { createBuiltInSharingRuntime } from "../shared-mobility-runtime.js";

const FRESHNESS = { fetchedAt: "2026-10-04T10:00:00.000Z", hasRealtimeData: false, isStale: false };
const QUERY = { west: "13.3", south: "52.4", east: "13.5", north: "52.6" };

const result: DataSourceResult = {
  id: "s1",
  name: "Station",
  coordinates: [13.4, 52.5],
  source: "src",
  variant: "open",
};

/** A cache that stores what `shouldCache` lets it, as the host's does. */
function memoryCache(): CacheClient {
  const store = new Map<string, unknown>();
  return {
    get: async () => null,
    set: async () => undefined,
    del: async () => undefined,
    async withCache<T>(
      key: string,
      _ttl: number,
      fn: (signal: AbortSignal) => Promise<T>,
      _callerSignal?: AbortSignal,
      shouldCache?: (value: T) => boolean,
    ): Promise<T> {
      if (store.has(key)) return store.get(key) as T;
      const value = await fn(new AbortController().signal);
      if (shouldCache?.(value) ?? true) store.set(key, value);
      return value;
    },
  };
}

function provider(over: Partial<MobilityDataSourceProvider> = {}): MobilityDataSourceProvider {
  return {
    id: "fuel",
    meta: { minZoom: 8, showResultsList: true, markerStyle: { type: "icon" } },
    attribution: [],
    getFilters: async () => [],
    search: vi.fn(async () => ({ data: [result], attributions: [], freshness: FRESHNESS })),
    getDetail: async () => ({ data: null, attributions: [], freshness: FRESHNESS }),
    ...over,
  } as MobilityDataSourceProvider;
}

function ctxWith(p: MobilityDataSourceProvider) {
  const ctx = createMockIntegrationContext({ id: "data-source", cache: memoryCache() });
  const integration = {
    manifest: { id: p.id, frontend: { searchCategory: { label: "Gas Stations" } } },
    providers: new Map([["data-source", [p]]]),
  };
  (
    ctx as { getIntegrationsByDomain: HostIntegrationContext["getIntegrationsByDomain"] }
  ).getIntegrationsByDomain = ((domain: string) =>
    domain === "data-source"
      ? [integration]
      : []) as HostIntegrationContext["getIntegrationsByDomain"];
  setup(ctx);
  return ctx;
}

function reply() {
  const send = vi.fn();
  return { send, status: vi.fn(() => ({ send })), header: vi.fn(), type: vi.fn() };
}

function route(ctx: ReturnType<typeof ctxWith>, path: string) {
  const registered = ctx.registered.routes.find((r) => r.method === "GET" && r.path === path);
  assert.isDefined(registered, `no GET ${path} route`);
  return registered.handler;
}

async function search(ctx: ReturnType<typeof ctxWith>, id = "fuel") {
  const res = reply();
  await route(ctx, "/:id/search")(routeRequest({ query: QUERY, params: { id } }), res);
  return res;
}

describe("data-source search route", () => {
  it.each(["area", "unavailable"] as const)(
    "passes a partial (%s) answer on and never caches it",
    async (partial) => {
      const p = provider({
        search: vi.fn(async () => ({
          data: [result],
          attributions: [],
          freshness: FRESHNESS,
          partial,
        })),
      });
      const ctx = ctxWith(p);

      const first = await search(ctx);
      await search(ctx);

      expect(p.search).toHaveBeenCalledTimes(2);
      expect(first.send).toHaveBeenCalledWith({
        data: [result],
        attributions: [],
        freshness: FRESHNESS,
        partial,
      });
      expect(first.header).toHaveBeenCalledWith("Cache-Control", "no-store");
    },
  );

  it.each(["deadline", "rejection"] as const)(
    "retries a sharing adapter after %s, then caches a complete hosted fallback",
    async (failure) => {
      const http = fakeHttpClient({
        "https://local.test/api/v1/rentals": httpStatus(503),
        "https://hosted.test/api/v1/rentals": JSON.stringify({
          providers: [],
          providerGroups: [],
          stations: [],
          vehicles: [],
          zones: [],
        }),
      });
      const owner = createMockIntegrationContext({
        http,
        requiredServices: { motis: "https://local.test" },
        manifest: {
          id: "bike-sharing",
          domains: ["data-source"],
          endpointConfigKeys: { transitous: "hosted" },
        },
        config: { hosted: "https://hosted.test" },
      });
      const { runtime, dataSources } = createBuiltInSharingRuntime(owner);
      runtime.enrichEnturMobilityItems = async () => {};
      const adapter = vi.fn(async () => ({ stations: [], vehicles: [] }));
      if (failure === "rejection") adapter.mockRejectedValueOnce(new Error("offline"));
      else adapter.mockReturnValueOnce(new Promise(() => {}));
      const p = createSharedMobilityProvider({
        id: "bike-sharing",
        meta: {
          minZoom: 12,
          placeCategory: "Bike",
          placeCategoryRaw: "bicycle_rental",
          markerStyle: {
            variantColors: {},
            defaultColor: "#fff",
            inactiveOpacity: 0.5,
            iconPath: "M0 0",
          },
        },
        formFactors: new Set(["bicycle"]),
        searchCacheTtl: 120,
        detailCacheTtl: 120,
        mapContextCacheTtl: 300,
        detailStore: { ttlSeconds: 600, maxL1Items: 50 },
        cache: owner.cache,
        runtime,
        dataSources,
        loadInventory: (bbox) =>
          runtime.orchestrate(bbox, {
            category: "bike",
            motisFormFactors: ["bicycle"],
            adapters: [
              { id: "direct", fetch: adapter },
              {
                id: "available",
                fetch: async () => ({
                  stations: [],
                  vehicles: [
                    {
                      id: "one",
                      coordinates: [13.4, 52.5],
                      formFactor: "bicycle",
                      isReserved: false,
                      isDisabled: false,
                      sources: ["gbfs"],
                      contributors: [{ sourceId: "gbfs", name: "GBFS" }],
                    },
                  ],
                }),
              },
            ],
          }),
      });
      const ctx = ctxWith(p);
      vi.useFakeTimers();
      try {
        const first = search(ctx, p.id);
        await vi.advanceTimersByTimeAsync(15_000);
        const partial = await first;
        expect(partial.header).toHaveBeenCalledWith("Cache-Control", "no-store");
        expect(partial.send.mock.calls[0]?.[0]).toMatchObject({
          partial: "unavailable",
          data: [{ id: "v:one" }],
          attributions: [{ sourceId: "gbfs" }],
        });
        const recovered = await search(ctx, p.id);
        expect(recovered.header).toHaveBeenCalledWith("Cache-Control", "public, max-age=120");
        expect(recovered.send.mock.calls[0]?.[0]).not.toHaveProperty("partial");
        await search(ctx, p.id);
        expect(adapter).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
        runtime.dispose();
      }
    },
  );

  it("caches a complete answer and leaves `partial` out of it", async () => {
    const p = provider();
    const ctx = ctxWith(p);

    const first = await search(ctx);
    await search(ctx);

    expect(p.search).toHaveBeenCalledTimes(1);
    expect(first.send).toHaveBeenCalledWith({
      data: [result],
      attributions: [],
      freshness: FRESHNESS,
    });
  });
});

describe("data-source list route", () => {
  it("lists a data source only while it is available", async () => {
    let available = false;
    const ctx = ctxWith(provider({ isAvailable: () => available }));
    const list = async () => {
      const res = reply();
      await route(ctx, "/")(routeRequest({ query: {} }), res);
      return (nth(res.send.mock.calls, 0)[0] as { sources: { id: string }[] }).sources;
    };

    expect(await list()).toEqual([]);
    available = true;
    expect((await list()).map((s) => s.id)).toEqual(["fuel"]);
    available = false;
    expect(await list()).toEqual([]);
  });

  it("lets a source look its availability up before it is asked", async () => {
    let available = false;
    const refreshAvailability = vi.fn(async () => {
      available = true;
    });
    const ctx = ctxWith(provider({ isAvailable: () => available, refreshAvailability }));
    const res = reply();
    await route(ctx, "/")(routeRequest({ query: {} }), res);
    expect(nth(res.send.mock.calls, 0)[0]).toMatchObject({ sources: [{ id: "fuel" }] });
    expect(refreshAvailability).toHaveBeenCalledTimes(1);

    // A failed look-up keeps the last answer and the list.
    refreshAvailability.mockRejectedValueOnce(new Error("busy"));
    const again = reply();
    await route(ctx, "/")(routeRequest({ query: {} }), again);
    expect(nth(again.send.mock.calls, 0)[0]).toMatchObject({ sources: [{ id: "fuel" }] });
  });

  it("lists the filters the running provider defines, never a cached earlier set", async () => {
    let filters = [{ id: "old", label: "Old", type: "toggle" as const }];
    const ctx = ctxWith(provider({ getFilters: async () => filters }));
    const list = async () => {
      const res = reply();
      await route(ctx, "/")(routeRequest({ query: {} }), res);
      return nth(
        (nth(res.send.mock.calls, 0)[0] as { sources: { filters: { id: string }[] }[] }).sources,
        0,
      ).filters;
    };

    expect((await list()).map((f) => f.id)).toEqual(["old"]);
    filters = [{ id: "new", label: "New", type: "toggle" as const }];
    expect((await list()).map((f) => f.id)).toEqual(["new"]);
  });

  it("lists a data source that does not say whether it is available", async () => {
    const ctx = ctxWith(provider());
    const res = reply();
    await route(ctx, "/")(routeRequest({ query: {} }), res);
    expect(nth(res.send.mock.calls, 0)[0]).toMatchObject({ sources: [{ id: "fuel" }] });
  });

  it("refreshes availability and loads filters concurrently while preserving registration order and failure isolation", async () => {
    let active = 0;
    let peakActive = 0;
    const delayed = async <T>(ms: number, fn: () => T): Promise<T> => {
      active += 1;
      peakActive = Math.max(peakActive, active);
      await new Promise((resolve) => setTimeout(resolve, ms));
      active -= 1;
      return fn();
    };

    const pSlow = provider({
      id: "slow",
      refreshAvailability: vi.fn(async () => delayed(35, () => undefined)),
      isAvailable: () => true,
      getFilters: vi.fn(async () =>
        delayed(25, () => [{ id: "slow-f", label: "Slow", type: "toggle" as const }]),
      ),
    });
    const pUnavailable = provider({
      id: "offline",
      refreshAvailability: vi.fn(async () => delayed(10, () => undefined)),
      isAvailable: () => false,
      getFilters: vi.fn(async () => []),
    });
    const pWarn = provider({
      id: "flaky",
      refreshAvailability: vi.fn(async () => {
        await delayed(15, () => undefined);
        throw new Error("probe timeout");
      }),
      isAvailable: () => true,
      getFilters: vi.fn(async () =>
        delayed(10, () => [{ id: "flaky-f", label: "Flaky", type: "toggle" as const }]),
      ),
    });
    const pFast = provider({
      id: "fast",
      refreshAvailability: vi.fn(async () => delayed(5, () => undefined)),
      isAvailable: () => true,
      getFilters: vi.fn(async () =>
        delayed(5, () => [{ id: "fast-f", label: "Fast", type: "toggle" as const }]),
      ),
    });

    const ctx = createMockIntegrationContext({ id: "data-source", cache: memoryCache() });
    const warnSpy = vi.spyOn(ctx.log, "warn");
    const integrations = [
      {
        manifest: { id: "slow", frontend: { searchCategory: { label: "Slow Source" } } },
        providers: new Map([["data-source", [pSlow, pUnavailable]]]),
      },
      {
        manifest: { id: "flaky", frontend: { searchCategory: { label: "Flaky Source" } } },
        providers: new Map([["data-source", [pWarn]]]),
      },
      {
        manifest: { id: "fast", frontend: { searchCategory: { label: "Fast Source" } } },
        providers: new Map([["data-source", [pFast]]]),
      },
    ];
    (
      ctx as { getIntegrationsByDomain: HostIntegrationContext["getIntegrationsByDomain"] }
    ).getIntegrationsByDomain = ((domain: string) =>
      domain === "data-source"
        ? integrations
        : []) as HostIntegrationContext["getIntegrationsByDomain"];
    setup(ctx);

    const res = reply();
    await route(ctx, "/")(routeRequest({ query: {} }), res);
    const { sources } = nth(res.send.mock.calls, 0)[0] as {
      sources: { id: string; name: string; filters: { id: string }[] }[];
    };

    expect(peakActive).toBeGreaterThanOrEqual(3);
    expect(sources.map((s) => s.id)).toEqual(["slow", "flaky", "fast"]);
    expect(sources.map((s) => s.filters[0]?.id)).toEqual(["slow-f", "flaky-f", "fast-f"]);
    expect(pUnavailable.getFilters).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith("flaky: availability unknown", expect.any(Error));
  });

  it("rethrows the earliest registered provider getFilters rejection regardless of rejection timing", async () => {
    const pFirst = provider({
      id: "first",
      isAvailable: () => true,
      getFilters: vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        throw new Error("first provider failed");
      }),
    });
    const pSecond = provider({
      id: "second",
      isAvailable: () => true,
      getFilters: vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        throw new Error("second provider failed");
      }),
    });

    const ctx = createMockIntegrationContext({ id: "data-source", cache: memoryCache() });
    const integrations = [
      {
        manifest: { id: "first", frontend: { searchCategory: { label: "First" } } },
        providers: new Map([["data-source", [pFirst]]]),
      },
      {
        manifest: { id: "second", frontend: { searchCategory: { label: "Second" } } },
        providers: new Map([["data-source", [pSecond]]]),
      },
    ];
    (
      ctx as { getIntegrationsByDomain: HostIntegrationContext["getIntegrationsByDomain"] }
    ).getIntegrationsByDomain = ((domain: string) =>
      domain === "data-source"
        ? integrations
        : []) as HostIntegrationContext["getIntegrationsByDomain"];
    setup(ctx);

    const res = reply();
    await expect(route(ctx, "/")(routeRequest({ query: {} }), res)).rejects.toThrow(
      "first provider failed",
    );
  });
});

describe("data-source detail route", () => {
  const station: DataSourceDetail = {
    id: "s1",
    sources: ["src"],
    name: "Station",
    coordinates: [8.6247, 47.7034],
    openingHours: "Mo-Sa 08:00-18:00",
    sections: [],
  };

  async function detail(ctx: ReturnType<typeof ctxWith>) {
    const res = reply();
    await route(ctx, "/:id/detail/*")(
      routeRequest({ query: {}, params: { id: "fuel", "*": "s1" } }),
      res,
    );
    return res;
  }

  const sent = (res: ReturnType<typeof reply>) =>
    (nth(res.send.mock.calls, 0)[0] as { data: DataSourceDetail }).data;

  afterEach(() => {
    vi.useRealTimers();
  });

  it("evaluates the hours at the item's place for each response, never caching the verdict", async () => {
    // Thursday 22:05 in Schaffhausen.
    vi.useFakeTimers({ now: new Date("2026-10-22T20:05:00Z"), toFake: ["Date"] });
    const getDetail = vi.fn(async () => ({
      data: station,
      attributions: [],
      freshness: FRESHNESS,
    }));
    const ctx = ctxWith(provider({ getDetail }));

    const first = await detail(ctx);
    vi.setSystemTime(new Date("2026-10-23T06:30:00Z"));
    const second = await detail(ctx);

    expect(getDetail).toHaveBeenCalledTimes(1);
    expect(first.header).toHaveBeenCalledWith("Cache-Control", "no-store");
    expect(sent(first).openingHoursInfo).toMatchObject({
      validUntil: "2026-10-22T20:06:00.000Z",
      status: {
        isOpen: false,
        nextChange: { kind: "opens", at: "08:00", day: "tomorrow" },
      },
    });
    expect(sent(second).openingHoursInfo).toMatchObject({
      validUntil: "2026-10-23T06:31:00.000Z",
      status: { isOpen: true, nextChange: { kind: "closes", at: "18:00", day: "today" } },
    });
  });

  it("lets a detail without hours be cached by the browser", async () => {
    const { openingHours: _, ...withoutHours } = station;
    const ctx = ctxWith(
      provider({
        getDetail: async () => ({ data: withoutHours, attributions: [], freshness: FRESHNESS }),
      }),
    );

    const res = await detail(ctx);

    expect(sent(res).openingHoursInfo).toBeUndefined();
    expect(res.header).toHaveBeenCalledWith(
      "Cache-Control",
      expect.stringMatching(/^public, max-age=\d+$/),
    );
  });
});

it("keeps the edges of clipped map context aligned after a small pan", async () => {
  const ctx = ctxWith(
    provider({
      getMapContext: async ({ west }) => ({
        data: {
          geojson: {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                properties: {},
                geometry: {
                  type: "Polygon",
                  coordinates: [
                    [
                      [west, 52.4],
                      [13.5, 52.4],
                      [13.5, 52.6],
                      [west, 52.4],
                    ],
                  ],
                },
              },
            ],
          },
        },
        attributions: [],
        freshness: FRESHNESS,
      }),
    }),
  );
  for (const west of ["13.3", "13.3001"]) {
    const res = reply();
    await route(ctx, "/:id/map-context")(
      routeRequest({ query: { ...QUERY, west }, params: { id: "fuel" } }),
      res,
    );
    expect(
      res.send.mock.calls[0]?.[0].data.geojson.features[0].geometry.coordinates[0][0][0],
    ).toBeCloseTo(Number(west), 8);
  }
});
