import {
  createFencedMemoryCache,
  createMockIntegrationContext,
  createPassthroughCache,
  createRecordingReply,
  fakeHttpClient,
  httpStatus,
  routeRequest,
} from "@openmapx/integration-framework/testing";
import type { UpstreamRuntime } from "@openmapx/integration-framework/upstream-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildRainViewerTileUrl, canonicalizeRainViewerHost, setup } from "./index.js";

interface Sent {
  status: number;
  body: unknown;
}

async function callRadarMeta(host: string) {
  const http = fakeHttpClient({
    "api.rainviewer.com/public/weather-maps.json": {
      host,
      radar: {
        past: [{ time: 1, path: "/v2/radar/1" }],
        nowcast: [],
      },
    },
  });
  const cache = createFencedMemoryCache();
  const ctx = createMockIntegrationContext({ cache, http });
  setup(ctx);
  const route = ctx.registered.routes.find((candidate) => candidate.path === "/radar/meta");
  if (!route) throw new Error("no /radar/meta route");

  const sent: Sent = { status: 200, body: undefined };
  const reply = {
    status(code: number) {
      sent.status = code;
      return reply;
    },
    send(body: unknown) {
      sent.body = body;
      return reply;
    },
  };
  await route.handler({ query: {}, params: {}, headers: {} } as never, reply as never);
  return { cache, sent };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("RainViewer metadata host", () => {
  it.each([
    ["https://rainviewer.com", "https://rainviewer.com"],
    ["https://RAINVIEWER.COM/", "https://rainviewer.com"],
    ["https://tilecache.rainviewer.com", "https://tilecache.rainviewer.com"],
    ["https://EU.TILECACHE.RAINVIEWER.COM:443/", "https://eu.tilecache.rainviewer.com"],
  ])("canonicalizes the trusted HTTPS origin %s", (input, expected) => {
    expect(canonicalizeRainViewerHost(input)).toBe(expected);
  });

  it.each([
    "http://rainviewer.com",
    "https://user:secret@rainviewer.com",
    "https://rainviewer.com:8443",
    "https://rainviewer.com/tiles",
    "https://rainviewer.com?target=attacker.example",
    "https://rainviewer.com#attacker.example",
    "https://attacker.example",
    "https://rainviewer.com.attacker.example",
    "https://notrainviewer.com",
  ])("rejects the untrusted or non-origin value %s", (input) => {
    expect(canonicalizeRainViewerHost(input)).toBeNull();
  });

  it("caches only the canonical trusted origin", async () => {
    const { cache, sent } = await callRadarMeta("https://EU.TILECACHE.RAINVIEWER.COM:443/");

    expect(sent).toMatchObject({
      status: 200,
      body: { host: "https://eu.tilecache.rainviewer.com" },
    });
    expect(cache.values.get("weather:radar:meta")).toMatchObject({
      host: "https://eu.tilecache.rainviewer.com",
    });
    expect(cache.ttls.get("weather:radar:meta")).toBe(300);
  });

  it("rejects metadata with an untrusted host before caching", async () => {
    const { cache, sent } = await callRadarMeta("https://rainviewer.com.attacker.example");

    expect(sent).toEqual({ status: 502, body: { error: "RainViewer unavailable" } });
    expect(cache.values.has("weather:radar:meta")).toBe(false);
  });

  it("answers 502 without caching when RainViewer fails", async () => {
    const cacheSet = vi.fn(async () => undefined);
    const ctx = createMockIntegrationContext({
      cache: { ...createPassthroughCache(), set: cacheSet },
      http: fakeHttpClient(() => httpStatus(503)),
    });
    setup(ctx);
    const route = ctx.registered.routes.find((candidate) => candidate.path === "/radar/meta");
    const { reply, result } = createRecordingReply();
    await route?.handler(
      { query: {}, params: {}, body: undefined, clientKey: "c", headers: {} },
      reply,
    );

    expect(result).toMatchObject({ status: 502, body: { error: "RainViewer unavailable" } });
    expect(cacheSet).not.toHaveBeenCalled();
  });

  it.each([
    ".attacker.example",
    "@127.0.0.1",
    "//attacker.example",
    "/v2/radar/1?target=attacker.example",
  ])("keeps the metadata frame path %s inside the trusted origin", (framePath) => {
    const tileUrl = new URL(
      buildRainViewerTileUrl("https://tilecache.rainviewer.com", framePath, "8", "130", "84"),
    );

    expect(tileUrl.origin).toBe("https://tilecache.rainviewer.com");
    expect(tileUrl.username).toBe("");
    expect(tileUrl.password).toBe("");
  });

  it("keeps a malicious cached frame path inside the trusted origin in the tile route", async () => {
    const framePath = ".attacker.example";
    const cachedMeta = {
      host: "https://tilecache.rainviewer.com",
      past: [{ time: 1, path: framePath }],
      nowcast: [],
    };
    const cache = {
      ...createPassthroughCache(),
      get: async <T>() => cachedMeta as T,
      withCache: async <T>() => cachedMeta as T,
    };
    const http = fakeHttpClient(() => ({
      status: 200,
      headers: { "content-type": "image/png" },
      stream: new Blob([new Uint8Array([1, 2, 3])]).stream(),
    }));
    const ctx = createMockIntegrationContext({ cache, http });
    setup(ctx);
    const route = ctx.registered.routes.find(
      (candidate) => candidate.path === "/radar/tile/:z/:x/:y",
    );
    if (!route) throw new Error("no radar tile route");
    const { reply, result } = createRecordingReply();

    await route.handler(
      {
        query: { path: framePath },
        params: { z: "8", x: "130", y: "84" },
        body: undefined,
        clientKey: "c",
        headers: {},
        signal: new AbortController().signal,
      },
      reply,
    );

    expect(result.status).toBe(200);
    expect(route.options?.rateLimitTier).toBe("tile");
    expect(http.calls).toHaveLength(1);
    const requestedUrl = new URL(http.calls[0]?.url ?? "");
    expect(requestedUrl.origin).toBe("https://tilecache.rainviewer.com");
    expect(requestedUrl.pathname).toContain("/.attacker.example/256/8/130/84/");
  });
});

describe("radar tiles after the metadata expires", () => {
  function radarSetup() {
    const now = Math.floor(Date.now() / 1000);
    let frames = [{ time: now - 600, path: "/v2/radar/1" }];
    const http = fakeHttpClient((req) =>
      req.url.includes("weather-maps.json")
        ? { host: "https://tilecache.rainviewer.com", radar: { past: frames, nowcast: [] } }
        : {
            status: 200,
            headers: { "content-type": "image/png" },
            stream: new Blob([new Uint8Array([1])]).stream(),
          },
    );
    const cache = createFencedMemoryCache();
    const ctx = createMockIntegrationContext({ cache, http });
    setup(ctx);
    const route = ctx.registered.routes.find((r) => r.path === "/radar/tile/:z/:x/:y");
    if (!route) throw new Error("no radar tile route");
    const tile = async (path: string) => {
      const { reply, result } = createRecordingReply();
      await route.handler(
        {
          query: { path },
          params: { z: "8", x: "130", y: "84" },
          body: undefined,
          clientKey: "c",
          headers: {},
          signal: new AbortController().signal,
        },
        reply,
      );
      return result.status;
    };
    return {
      tile,
      cache,
      http,
      publish: (next: typeof frames) => {
        frames = next;
      },
    };
  }

  it("checks recent frames only when the current metadata cannot authorize the tile", async () => {
    const radar = radarSetup();
    expect(await radar.tile("/v2/radar/1")).toBe(200);
    const reads = vi.spyOn(radar.cache, "get");
    expect(await radar.tile("/v2/radar/1")).toBe(200);
    expect(reads).not.toHaveBeenCalledWith("weather:radar:recent-frames");
    expect(await radar.tile("/v2/radar/unknown")).toBe(400);
    expect(reads).toHaveBeenCalledWith("weather:radar:recent-frames");
  });

  it("fetches the metadata again instead of failing the tile", async () => {
    const radar = radarSetup();
    expect(await radar.tile("/v2/radar/1")).toBe(200);
    expect(radar.http.calls.some((call) => call.url.includes("weather-maps.json"))).toBe(true);
  });

  it("refreshes the metadata once for a burst of tiles", async () => {
    const radar = radarSetup();
    const pending = new Map<string, Promise<unknown>>();
    const withCache = radar.cache.withCache.bind(radar.cache);
    radar.cache.withCache = (key, ttl, fn) => {
      const running =
        pending.get(key) ?? withCache(key, ttl, fn).finally(() => pending.delete(key));
      pending.set(key, running);
      return running as never;
    };
    await Promise.all([
      radar.tile("/v2/radar/1"),
      radar.tile("/v2/radar/1"),
      radar.tile("/v2/radar/1"),
    ]);
    expect(radar.http.calls.filter((call) => call.url.includes("weather-maps.json"))).toHaveLength(
      1,
    );
  });

  it("stops serving a frame two hours after RainViewer published it", async () => {
    const radar = radarSetup();
    const now = Math.floor(Date.now() / 1000);
    radar.publish([{ time: now - 7_100, path: "/v2/radar/old" }]);
    expect(await radar.tile("/v2/radar/old")).toBe(200);
    radar.publish([{ time: now, path: "/v2/radar/new" }]);
    await radar.cache.del("weather:radar:meta");
    vi.spyOn(Date, "now").mockReturnValue((now + 200) * 1000);
    expect(await radar.tile("/v2/radar/new")).toBe(200);
    expect(await radar.tile("/v2/radar/old")).toBe(400);
  });

  it("serves a frame a viewer still shows after RainViewer moved on, and nothing else", async () => {
    const radar = radarSetup();
    expect(await radar.tile("/v2/radar/1")).toBe(200);
    radar.publish([{ time: Math.floor(Date.now() / 1000), path: "/v2/radar/2" }]);
    await radar.cache.del("weather:radar:meta");
    expect(await radar.tile("/v2/radar/2")).toBe(200);
    expect(await radar.tile("/v2/radar/1")).toBe(200);
    expect(await radar.tile("/v2/radar/999")).toBe(400);
  });
});

describe("OpenWeatherMap tile route", () => {
  type Admission = Awaited<ReturnType<NonNullable<UpstreamRuntime["admitSharedRequest"]>>>;

  function owmRoute(
    responder: Parameters<typeof fakeHttpClient>[0],
    admitSharedRequest = vi.fn(
      async (): Promise<Admission> => ({ allowed: true, remaining: null }),
    ),
  ) {
    const http = fakeHttpClient(responder);
    const ctx = {
      ...createMockIntegrationContext({
        cache: createFencedMemoryCache(),
        http,
        config: { owmApiKey: "owm-secret" },
      }),
      upstreamRuntime: { admitSharedRequest } as unknown as UpstreamRuntime,
    };
    setup(ctx);
    const route = ctx.registered.routes.find((r) => r.path === "/tiles/:layer/:z/:x/:y.png");
    if (!route) throw new Error("no OWM tile route");
    const call = async (params: Record<string, string>) => {
      const { reply, result } = createRecordingReply();
      await route.handler(
        { query: {}, params, body: undefined, clientKey: "c", headers: {} },
        reply,
      );
      return result;
    };
    return { http, route, call };
  }

  const png = () => ({
    status: 200,
    headers: { "content-type": "image/png" },
    stream: new Blob([new Uint8Array([1])]).stream(),
  });

  it("requests the validated tile with the key in the query on the tile tier", async () => {
    const { http, route, call } = owmRoute(png);

    const result = await call({ layer: "temp_new", z: "3", x: "4", y: "2" });

    expect(result.status).toBe(200);
    expect(route.options?.rateLimitTier).toBe("tile");
    expect(http.calls[0]?.url).toBe(
      "https://tile.openweathermap.org/map/temp_new/3/4/2.png?appid=owm-secret",
    );
  });

  it.each([
    ["an encoded slash in y", { z: "3", x: "4", y: "..%2F..%2Fdata%2F2.5%2Fweather" }],
    ["a decoded traversal in x", { z: "3", x: "../../data", y: "2" }],
    ["a fractional coordinate", { z: "3", x: "4.5", y: "2" }],
    ["x outside the zoom grid", { z: "3", x: "8", y: "2" }],
  ])("refuses %s before spending the key", async (_label, coordinates) => {
    const admit = vi.fn(async (): Promise<Admission> => ({ allowed: true, remaining: null }));
    const { http, call } = owmRoute(png, admit);

    const result = await call({ layer: "temp_new", ...coordinates });

    expect(result.status).toBe(400);
    expect(http.calls).toHaveLength(0);
    expect(admit).not.toHaveBeenCalled();
  });

  it("fetches a tile once for all viewers, and each layer on its own", async () => {
    const admit = vi.fn(async (): Promise<Admission> => ({ allowed: true, remaining: null }));
    const { http, call } = owmRoute(png, admit);
    const tile = { z: "3", x: "4", y: "2" };

    const first = await call({ layer: "temp_new", ...tile });
    const second = await call({ layer: "temp_new", ...tile });
    expect(second.body).toEqual(first.body);
    expect(http.calls).toHaveLength(1);
    await call({ layer: "wind_new", ...tile });
    expect(http.calls).toHaveLength(2);
    expect(admit).toHaveBeenCalledTimes(2);
  });

  it("asks OpenWeatherMap for nothing once the key's daily budget is spent", async () => {
    const { http, call } = owmRoute(
      png,
      vi.fn(
        async (): Promise<Admission> => ({
          allowed: false,
          reason: "quota",
          retryAfterMs: 90_000,
        }),
      ),
    );

    const result = await call({ layer: "temp_new", z: "3", x: "4", y: "2" });

    expect(result).toMatchObject({
      status: 429,
      headers: { "retry-after": "90", "cache-control": "no-store" },
    });
    expect(http.calls).toHaveLength(0);
  });

  it("does not relay an upstream authorization failure to the browser", async () => {
    const { call } = owmRoute(() => httpStatus(401));
    const result = await call({ layer: "temp_new", z: "3", x: "4", y: "2" });
    expect(result.status).toBe(502);
  });

  it("refuses unknown layers", async () => {
    const { http, call } = owmRoute(png);
    expect((await call({ layer: "secret_layer", z: "1", x: "0", y: "0" })).status).toBe(400);
    expect(http.calls).toHaveLength(0);
  });
});

it("requires approval in addition to the configured key", async () => {
  const ctx = createMockIntegrationContext({ config: { owmApiKey: "key" } });
  const denied = new Set(["openweathermap"]);
  ctx.getDisallowedSourceIds = async () => denied;
  setup(ctx);
  const route = ctx.registered.routes.find((r) => r.path === "/config");
  if (!route) throw Error("missing config route");
  for (const available of [false, true]) {
    const { reply, result } = createRecordingReply();
    await route.handler(routeRequest(), reply);
    expect(result.body).toMatchObject({ temperature: available });
    denied.clear();
  }
});
