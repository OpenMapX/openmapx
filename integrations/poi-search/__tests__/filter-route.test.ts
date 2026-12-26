import { OverpassTimeoutError, OverpassUnavailableError } from "@openmapx/core";
import { setOsmQueryEngineState } from "@openmapx/core/utils/osm-query-state";
import type { HostIntegrationContext } from "@openmapx/integration-framework";
import { nth } from "@openmapx/integration-framework/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { overpassProvider } from "../../poi-overpass/index";
import { setup } from "../index";

type RouteHandler = (
  req: {
    signal?: AbortSignal;
    query: Record<string, string | undefined>;
    params: Record<string, string>;
    body: unknown;
  },
  reply: FakeReply,
) => Promise<void> | void;

interface FakeReply {
  header: (k: string, v: string) => FakeReply;
  send: (p: unknown) => FakeReply;
  status: (n: number) => FakeReply;
  payload: unknown;
  statusCode: number;
}

function makeReply(): FakeReply {
  const reply: FakeReply = {
    payload: undefined,
    statusCode: 200,
    header() {
      return reply;
    },
    send(p) {
      reply.payload = p;
      return reply;
    },
    status(n) {
      reply.statusCode = n;
      return reply;
    },
  };
  return reply;
}

function makeRouteCtx(): HostIntegrationContext & { routes: Map<string, RouteHandler> } {
  const routes = new Map<string, RouteHandler>();
  const ctx = {
    registerSearchSuggestionProvider() {},
    registerRoute(method: string, path: string, handler: RouteHandler) {
      routes.set(`${method} ${path}`, handler);
    },
    getIntegrationsByDomain: () => [],
    getProviderOrder: () => [],
    getProviderOrderFingerprint: () => "order",
    getRequiredService: () => ({}),
    cache: {
      async withCache<T>(_k: string, _ttl: number, fn: () => Promise<T>): Promise<T> {
        return fn();
      },
    },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    routes,
  } as unknown as HostIntegrationContext & { routes: Map<string, RouteHandler> };
  return ctx;
}

const VALID_FILTER = {
  selectors: [{ tags: [{ key: "amenity", op: "=", value: "cafe" }] }],
};

const VALID_BBOX = { south: 48.85, west: 2.33, north: 48.87, east: 2.37 };

function getHandler(
  ctx: HostIntegrationContext & { routes: Map<string, RouteHandler> },
): RouteHandler {
  const handler = ctx.routes.get("POST /filter");
  if (!handler) throw new Error("POST /filter not registered");
  return handler;
}

describe("POST /filter route", () => {
  afterEach(() => vi.useRealTimers());

  it("passes the caller to the cache and only the shared cancellation signal to Overpass", async () => {
    const caller = new AbortController();
    const shared = new AbortController();
    const ctx = makeRouteCtx();
    const load = vi.fn(async (_key, _ttl, fn) => fn(shared.signal));
    ctx.cache.withCache = load as typeof ctx.cache.withCache;
    (ctx as unknown as Record<string, unknown>).getIntegrationsByDomain = () => [
      { providers: new Map([["poi-search", [overpassProvider]]]) },
    ];
    setup(ctx);
    const transport = vi.fn(async (_url: string, init?: RequestInit) => {
      caller.abort();
      expect(init?.signal?.aborted).toBe(false);
      shared.abort();
      expect(init?.signal?.aborted).toBe(true);
      return Response.json({ elements: [], remark: "runtime error: Query timed out" });
    });
    setOsmQueryEngineState({
      engines: [{ serviceId: "overpass", url: "http://local" }],
      selectionVerified: true,
      allowPublicOverpass: false,
    });
    vi.stubGlobal("fetch", transport);
    try {
      const request = {
        signal: caller.signal,
        query: {},
        params: {},
        body: { filter: VALID_FILTER, ...VALID_BBOX },
      };
      await expect(getHandler(ctx)(request, makeReply())).rejects.toBe(shared.signal.reason);
      expect(load).toHaveBeenCalledWith(
        expect.any(String),
        300,
        expect.any(Function),
        caller.signal,
      );
      expect(transport).toHaveBeenCalledTimes(1);
    } finally {
      setOsmQueryEngineState(null);
      vi.unstubAllGlobals();
    }
  });

  it("names the category of each result in the requested language", async () => {
    const ctx = makeRouteCtx();
    const place = { name: "Imbiss", coordinates: [13.4, 52.5] };
    const provider = {
      id: "fake-overpass",
      categories: [],
      search: vi.fn(),
      searchByFilter: vi.fn(async () => [
        {
          ...place,
          id: "osm:node/1",
          category: "fast_food",
          osmTags: { amenity: "fast_food" },
        },
        { ...place, id: "overture:2", name: "Kette", category: "another_taxonomy" },
        { ...place, id: "acme:3", name: "Laden", category: "bakery", categoryLabel: "Backstube" },
      ]),
    };
    (ctx as unknown as Record<string, unknown>).getIntegrationsByDomain = () => [
      { providers: new Map([["poi-search", [provider]]]) },
    ];
    setup(ctx);
    const reply = makeReply();
    const body = { filter: VALID_FILTER, ...VALID_BBOX, lang: "de" };
    await getHandler(ctx)({ query: {}, params: {}, body }, reply);
    const { results } = reply.payload as {
      results: Array<{ id: string; category: string; categoryLabel?: string }>;
    };
    const shown = Object.fromEntries(results.map((r) => [r.id, [r.category, r.categoryLabel]]));
    expect(shown).toEqual({
      "osm:node/1": ["fast_food", "Schnellimbiss"],
      "overture:2": ["another_taxonomy", undefined],
      // A provider's own label stays.
      "acme:3": ["bakery", "Backstube"],
    });
  });

  it("calls a place without a name by its kind in the requested language", async () => {
    const ctx = makeRouteCtx();
    const tap = { coordinates: [13.4, 52.5], category: "drinking_water" };
    const provider = {
      id: "fake-overpass",
      categories: [],
      search: vi.fn(),
      searchByFilter: vi.fn(async () => [
        {
          ...tap,
          id: "osm:node/1",
          name: "",
          osmTags: { amenity: "drinking_water" },
        },
        {
          ...tap,
          id: "osm:node/2",
          name: "Georgsbrunnen",
          osmTags: { amenity: "drinking_water" },
        },
        {
          coordinates: tap.coordinates,
          id: "osm:node/3",
          name: "",
          category: "pitch",
          osmTags: { leisure: "pitch", sport: "table_tennis" },
        },
        // Nothing says what this one is.
        { coordinates: tap.coordinates, id: "acme:4", name: "", category: "another_taxonomy" },
      ]),
    };
    (ctx as unknown as Record<string, unknown>).getIntegrationsByDomain = () => [
      { providers: new Map([["poi-search", [provider]]]) },
    ];
    setup(ctx);
    const reply = makeReply();
    const body = { filter: VALID_FILTER, ...VALID_BBOX, lang: "de" };
    await getHandler(ctx)({ query: {}, params: {}, body }, reply);
    const { results } = reply.payload as { results: Array<{ id: string; name: string }> };
    expect(Object.fromEntries(results.map((r) => [r.id, r.name]))).toEqual({
      "osm:node/1": "Trinkwasser",
      "osm:node/2": "Georgsbrunnen",
      "osm:node/3": "Tischtennisplatte",
    });
  });

  it("calls a place without a name after the preset that found it", async () => {
    const ctx = makeRouteCtx();
    const place = { coordinates: [13.4, 52.5], osmTags: {} };
    const provider = {
      id: "fake-overpass",
      categories: ["__preset__"],
      search: vi.fn(async () => [
        { ...place, id: "osm:node/1", name: "" },
        { ...place, id: "osm:node/2", name: "Windmühle Nord" },
      ]),
    };
    (ctx as unknown as Record<string, unknown>).getIntegrationsByDomain = () => [
      { providers: new Map([["poi-search", [provider]]]) },
    ];
    setup(ctx);
    const reply = makeReply();
    const edges = { south: "48.85", west: "2.33", north: "48.87", east: "2.37" };
    const query = { category: "preset:power/generator/source/wind", lang: "de", ...edges };
    await ctx.routes.get("GET /search")?.({ query, params: {}, body: undefined }, reply);
    const { results } = reply.payload as { results: Array<Record<string, unknown>> };
    expect(results).toMatchObject([
      { id: "osm:node/1", name: "Windkraftanlage", categoryLabel: "Windkraftanlage" },
      { id: "osm:node/2", name: "Windmühle Nord", categoryLabel: "Windkraftanlage" },
    ]);
  });

  it("re-evaluates a cached PH result at the response boundary", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-26T14:00:00Z"));
    const ctx = makeRouteCtx();
    let cached: unknown;
    ctx.cache.withCache = vi.fn(async (_key, _ttl, fn) => {
      cached ??= await fn();
      return cached;
    }) as typeof ctx.cache.withCache;
    (ctx as unknown as Record<string, unknown>).getIntegrationsByDomain = () => [
      {
        providers: new Map([
          [
            "poi-search",
            [
              {
                id: "fake-overpass",
                categories: [],
                search: vi.fn(),
                searchByFilter: vi.fn(async () => [
                  {
                    id: "osm:way/210081990",
                    name: "Centre Charlemagne",
                    coordinates: [6.0830154, 50.775736],
                    openingHours: "Tu-Su,PH 10:00-18:00",
                  },
                ]),
              },
            ],
          ],
        ]),
      },
    ];
    setup(ctx);
    const handler = getHandler(ctx);
    const request = { query: {}, params: {}, body: { filter: VALID_FILTER, ...VALID_BBOX } };
    const open = makeReply();
    await handler(request, open);
    expect(
      (open.payload as { results: Array<{ openingHoursInfo: { status: { isOpen: boolean } } }> })
        .results[0]?.openingHoursInfo.status.isOpen,
    ).toBe(true);
    vi.setSystemTime(new Date("2026-09-26T18:00:00Z"));
    const closed = makeReply();
    await handler(request, closed);
    const info = nth(
      (
        closed.payload as {
          results: Array<{
            openingHoursInfo: { status: { isOpen: boolean; isUnknown?: boolean } };
          }>;
        }
      ).results,
      0,
    ).openingHoursInfo;
    expect(info.status).toMatchObject({ isOpen: false });
    expect(info.status.isUnknown).toBeFalsy();
    expect(
      nth((cached as { results: Array<{ openingHoursInfo?: unknown }> }).results, 0)
        .openingHoursInfo,
    ).toBeUndefined();
  });
  it("200 with { results, partial } for a valid filter + bbox", async () => {
    const fakeResults = [{ id: "osm:node/1", name: "Test Cafe", coordinates: [2.35, 48.86] }];

    const ctx = makeRouteCtx();

    // Stub getIntegrationsByDomain so the orchestrator resolves a real provider
    const searchByFilterMock = vi.fn(async () => fakeResults);
    (ctx as unknown as Record<string, unknown>).getIntegrationsByDomain = () => [
      {
        providers: new Map([
          [
            "poi-search",
            [
              {
                id: "fake-overpass",
                categories: [],
                search: vi.fn(),
                searchByFilter: searchByFilterMock,
              },
            ],
          ],
        ]),
      },
    ];

    setup(ctx);
    const handler = getHandler(ctx);

    const reply = makeReply();
    await handler(
      {
        query: {},
        params: {},
        body: { filter: VALID_FILTER, ...VALID_BBOX },
      },
      reply,
    );

    expect(reply.statusCode).toBe(200);
    const payload = reply.payload as { results: unknown[]; partial: boolean };
    expect(payload).toMatchObject({ results: fakeResults, partial: false });
  });

  it("400 for an invalid filter (empty selectors array)", async () => {
    const ctx = makeRouteCtx();
    setup(ctx);
    const handler = getHandler(ctx);

    const reply = makeReply();
    await handler(
      {
        query: {},
        params: {},
        body: { filter: { selectors: [] }, ...VALID_BBOX },
      },
      reply,
    );

    expect(reply.statusCode).toBe(400);
    const payload = reply.payload as { error: string };
    expect(typeof payload.error).toBe("string");
    expect(payload.error).toMatch(/selectors/i);
  });

  it("400 for non-finite bbox value (east = NaN string)", async () => {
    const ctx = makeRouteCtx();
    setup(ctx);
    const handler = getHandler(ctx);

    const reply = makeReply();
    await handler(
      {
        query: {},
        params: {},
        body: {
          filter: VALID_FILTER,
          south: 48.85,
          west: 2.33,
          north: 48.87,
          east: "not-a-number",
        },
      },
      reply,
    );

    expect(reply.statusCode).toBe(400);
    expect(reply.payload).toEqual({ error: "Invalid bbox coordinates" });
  });

  it("400 for missing filter object", async () => {
    const ctx = makeRouteCtx();
    setup(ctx);
    const handler = getHandler(ctx);

    const reply = makeReply();
    await handler(
      {
        query: {},
        params: {},
        body: { filter: null, ...VALID_BBOX },
      },
      reply,
    );

    expect(reply.statusCode).toBe(400);
  });

  it("422 when orchestrator throws OverpassTimeoutError", async () => {
    const ctx = makeRouteCtx();

    (ctx as unknown as Record<string, unknown>).getIntegrationsByDomain = () => [
      {
        providers: new Map([
          [
            "poi-search",
            [
              {
                id: "fake-overpass",
                categories: [],
                search: vi.fn(),
                searchByFilter: vi.fn(async () => {
                  throw new OverpassTimeoutError();
                }),
              },
            ],
          ],
        ]),
      },
    ];

    setup(ctx);
    const handler = getHandler(ctx);

    const reply = makeReply();
    await handler(
      {
        query: {},
        params: {},
        body: { filter: VALID_FILTER, ...VALID_BBOX },
      },
      reply,
    );

    expect(reply.statusCode).toBe(422);
    expect(reply.payload).toEqual({
      error: "The area is too large; zoom in and try again",
      code: "AREA_TOO_LARGE",
    });
  });

  it("503 when Overpass is too busy to answer, which no smaller area fixes", async () => {
    const ctx = makeRouteCtx();

    (ctx as unknown as Record<string, unknown>).getIntegrationsByDomain = () => [
      {
        providers: new Map([
          [
            "poi-search",
            [
              {
                id: "fake-overpass",
                categories: [],
                search: vi.fn(),
                searchByFilter: vi.fn(async () => {
                  throw new OverpassUnavailableError();
                }),
              },
            ],
          ],
        ]),
      },
    ];

    setup(ctx);
    const handler = getHandler(ctx);

    const reply = makeReply();
    await handler(
      {
        query: {},
        params: {},
        body: { filter: VALID_FILTER, ...VALID_BBOX },
      },
      reply,
    );

    expect(reply.statusCode).toBe(503);
    expect(reply.payload).toEqual({
      error: "Place search is unavailable; try again later",
      code: "OVERPASS_UNAVAILABLE",
    });
  });

  it("sets Cache-Control header on success", async () => {
    const ctx = makeRouteCtx();

    (ctx as unknown as Record<string, unknown>).getIntegrationsByDomain = () => [
      {
        providers: new Map([
          [
            "poi-search",
            [
              {
                id: "fake-overpass",
                categories: [],
                search: vi.fn(),
                searchByFilter: vi.fn(async () => []),
              },
            ],
          ],
        ]),
      },
    ];

    setup(ctx);
    const handler = getHandler(ctx);

    const reply = makeReply();
    const headers: Record<string, string> = {};
    reply.header = (k: string, v: string) => {
      headers[k] = v;
      return reply;
    };

    await handler(
      {
        query: {},
        params: {},
        body: { filter: VALID_FILTER, ...VALID_BBOX },
      },
      reply,
    );

    expect(reply.statusCode).toBe(200);
    expect(headers["Cache-Control"]).toBe("no-store");
  });
});
