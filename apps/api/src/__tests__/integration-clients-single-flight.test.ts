import "../test/integration-http";
import { runWithProviderDeadline } from "@openmapx/integration-framework";
import {
  createMockIntegrationContext,
  createNoopLogger,
  createRecordingReply,
  fakeHttpClient,
  routeRequest,
} from "@openmapx/integration-framework/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setup as setupEnturGeocoding } from "../../../../integrations/geocoding-entur/index.js";
import enturGeocodingManifest from "../../../../integrations/geocoding-entur/manifest.json";
import { collection as geocoderCollection } from "../../../../integrations/geocoding-entur/test-support.js";
import { setup as setupEnturLive } from "../../../../integrations/live-transit-entur/index";
import enturLiveManifest from "../../../../integrations/live-transit-entur/manifest.json";
import { setup as setupEnturTransit } from "../../../../integrations/transit-entur/index";
import enturTransitManifest from "../../../../integrations/transit-entur/manifest.json";
import { createSwissTransitClient } from "../../../../integrations/transit-opentransportdata-ch/client.js";
import { callArg } from "../test/mock-calls";

const { redisMock, sharedValues, sharedTtls, clearLeases } = vi.hoisted(() => {
  const sharedValues = new Map<string, string>();
  const sharedTtls = new Map<string, number>();
  const clearLeases = new Map<string, number>();
  const redisMock = {
    get: vi.fn(async (key: string) => sharedValues.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => {
      sharedValues.set(key, value);
      return "OK";
    }),
    setex: vi.fn(async (key: string, ttl: number, value: string) => {
      sharedValues.set(key, value);
      sharedTtls.set(key, ttl);
      return "OK";
    }),
    del: vi.fn(async (key: string) => (sharedValues.delete(key) ? 1 : 0)),
    publish: vi.fn(async () => 0),
    eval: vi.fn(async (script: string, keyCount: number, ...args: (string | number)[]) => {
      const [epochKey, key, ...parameters] = args as [string, string, ...(string | number)[]];
      const advance = () => {
        const next = Number(sharedValues.get(epochKey) ?? 0) + 1;
        sharedValues.set(epochKey, String(next));
        return next;
      };
      if (script.startsWith("-- begin-clear")) {
        clearLeases.set(String(parameters[0]), Date.now() + Number(parameters[1]));
        return advance();
      }
      if (script.startsWith("-- finish-clear")) {
        const valid = (clearLeases.get(String(parameters[0])) ?? 0) > Date.now();
        clearLeases.delete(String(parameters[0]));
        advance();
        return valid ? 1 : 0;
      }
      if (script.startsWith("-- renew-clear")) {
        const token = String(parameters[0]);
        if ((clearLeases.get(token) ?? 0) <= Date.now()) return 0;
        clearLeases.set(token, Date.now() + Number(parameters[1]));
        return 1;
      }
      if (keyCount === 3) parameters.shift();
      const [epoch, serialized, ttl] = parameters;
      for (const [token, expiry] of clearLeases)
        if (expiry <= Date.now()) clearLeases.delete(token);
      if (clearLeases.size || (sharedValues.get(epochKey) ?? "0") !== epoch) return 0;
      sharedValues.set(key, String(serialized));
      sharedTtls.set(key, Number(ttl));
      return 1;
    }),
  };
  return { redisMock, sharedValues, sharedTtls, clearLeases };
});

vi.mock("../redis", () => ({ redis: redisMock }));

import { createCacheClient, createHttpClient } from "../integration-clients";
import { cacheInvalidation } from "../services/cache-invalidation";
import { BoundedSingleFlight } from "../utils/bounded-single-flight";
import { httpCacheKey } from "../utils/http-cache-key";

it("refuses a seeded cached response for a private URL", async () => {
  const url = "http://127.0.0.1/private";
  sharedValues.set(httpCacheKey(url), JSON.stringify({ secret: "cached-private-data" }));
  await expect(
    createHttpClient(createNoopLogger()).get(url, { cache: { ttl: 30 } }),
  ).rejects.toMatchObject({ name: "HttpDestinationError", code: "HTTP_DESTINATION_REFUSED" });
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sharedValues.clear();
  sharedTtls.clear();
  clearLeases.clear();
  vi.clearAllMocks();
  redisMock.get.mockImplementation(async (key: string) => sharedValues.get(key) ?? null);
});
afterEach(() => vi.useRealTimers());

describe("integration cache single-flight", () => {
  it.each([
    ["data-source", false],
    ["routing", false],
    ["overlay-weather-alerts", true],
  ])("never reuses revocable results from %s before or during a clear", async (prefix, reads) => {
    const cache = createCacheClient(prefix, () => reads);
    const key = `int:${prefix}:result`;
    sharedValues.set(key, JSON.stringify("revoked"));
    const fetch = vi.fn(async () => "current");
    await expect(cache.withCache("result", 60, fetch)).resolves.toBe("current");
    await cacheInvalidation.invalidate(["int:*"], async () => {
      await expect(cache.withCache("result", 60, fetch)).resolves.toBe("current");
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(sharedValues.get(key)).toBe(JSON.stringify("revoked"));
  });

  it("does not mistake two failed epoch reads for an unchanged epoch", async () => {
    const cache = createCacheClient("data-source");
    const unavailable = new Error("offline");
    redisMock.get.mockRejectedValueOnce(unavailable).mockRejectedValueOnce(unavailable);
    try {
      await expect(cache.withCache("map", 60, async () => "old")).rejects.toThrow(
        "Provider policy changed",
      );
    } finally {
      redisMock.get.mockClear();
    }
  });

  it("keeps nothing of the request in which an integration first reads revocable data", async () => {
    let reads = false;
    const cache = createCacheClient("overlay-weather-alerts", () => reads);
    const load = async () => {
      reads = true;
      return "alerts";
    };
    await expect(cache.withCache("map", 60, load)).resolves.toBe("alerts");
    expect(await cache.get("map")).toBeNull();
  });

  it("rejects a late conditions result across withdrawal and never shares the old request", async () => {
    const cache = createCacheClient("overlay-earthquakes", () => true);
    const started = deferred();
    const release = deferred();
    const first = cache.withCache("map", 60, async () => {
      started.resolve();
      await release.promise;
      return "withdrawn";
    });
    await started.promise;
    await expect(cache.withCache("map", 60, async () => "current")).resolves.toBe("current");
    await cacheInvalidation.invalidate(["int:*"], async () => {});
    release.resolve();
    await expect(first).rejects.toThrow(/changed/);
    expect(await cache.get("map")).toBeNull();
  });

  it("starts a new withCache flight after clear and prevents the old fill overwriting shared data", async () => {
    const gate = deferred();
    const cache = createCacheClient("clear-race");
    let attempts = 0;
    const load = async () => {
      if (++attempts === 1) {
        await gate.promise;
        return "old";
      }
      return "fresh";
    };
    const first = cache.withCache("value", 60, load);
    await vi.waitFor(() => expect(attempts).toBe(1));
    await cacheInvalidation.invalidate(["int:clear-race:*"], async () => {
      sharedValues.delete("int:clear-race:value");
    });
    const second = cache.withCache("value", 60, load);
    try {
      await vi.waitFor(() => expect(attempts).toBe(2));
      await expect(second).resolves.toBe("fresh");
    } finally {
      gate.resolve();
      await first;
      await second;
    }
    expect(await cache.get("value")).toBe("fresh");
  });

  it("starts a new HTTP flight after clear and prevents old responses refilling shared data", async () => {
    const gate = deferred();
    let attempts = 0;
    vi.stubGlobal("fetch", async () => {
      if (++attempts === 1) {
        await gate.promise;
        return Response.json("old");
      }
      return Response.json("fresh");
    });
    const url = "https://weather.test/clear-race";
    const key = httpCacheKey(url);
    const http = createHttpClient(createNoopLogger());
    const first = http.get(url, { cache: { ttl: 60 } });
    await vi.waitFor(() => expect(attempts).toBe(1));
    await cacheInvalidation.invalidate(["int:http:*"], async () => {
      sharedValues.delete(key);
    });
    const second = http.get(url, { cache: { ttl: 60 } });
    try {
      await vi.waitFor(() => expect(attempts).toBe(2));
      await expect(second).resolves.toBe("fresh");
    } finally {
      gate.resolve();
      await first;
      await second;
    }
    expect(JSON.parse(sharedValues.get(key) ?? "null")).toBe("fresh");
  });

  it("does not publish a loader that ignores cancellation after all callers leave", async () => {
    const gate = deferred();
    const cache = createCacheClient("cancel-race");
    const controller = new AbortController();
    let started = false;
    const first = cache.withCache(
      "value",
      60,
      async () => {
        started = true;
        await gate.promise;
        return "abandoned";
      },
      controller.signal,
    );
    await vi.waitFor(() => expect(started).toBe(true));
    controller.abort(new Error("caller left"));
    await expect(first).rejects.toThrow("caller left");
    gate.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(await cache.get("value")).toBe(null);
  });

  it("forwards scoped invalidations and releases the subscription", async () => {
    const cache = createCacheClient("notifications");
    const events: boolean[] = [];
    const unsubscribe = cache.onInvalidate?.((event) => events.push(event.available));
    await cacheInvalidation.invalidate(["int:notifications:*"], async () => undefined);
    expect(events).toEqual([false, false, false]);
    unsubscribe?.();
    await cacheInvalidation.invalidate(["int:*"], async () => undefined);
    expect(events).toEqual([false, false, false]);
  });

  it.each([undefined, 60])("blocks direct cache.set during a clear with TTL %s", async (ttl) => {
    const cache = createCacheClient("direct-set");
    await cacheInvalidation.invalidate(["int:direct-set:*"], async () => {
      await cache.set("value", "during", ttl);
      expect(await cache.get("value")).toBe(null);
    });
    await cache.set("value", "after", ttl);
    expect(await cache.get("value")).toBe("after");
    expect(sharedTtls.get("int:direct-set:value")).toBe(ttl ?? 0);
  });

  it.each(["cache", "http"] as const)(
    "continues %s acquisition after a shared read stops replying",
    async (mode) => {
      vi.useFakeTimers();
      redisMock.get.mockImplementation(async (key: string) => {
        if (key.startsWith("openmapx:")) return sharedValues.get(key) ?? null;
        return new Promise<never>(() => {});
      });
      vi.stubGlobal("fetch", async () => Response.json("fresh"));
      const work =
        mode === "cache"
          ? createCacheClient("read-timeout").withCache("value", 60, async () => "fresh")
          : createHttpClient(createNoopLogger()).get("https://weather.test/read-timeout", {
              cache: { ttl: 60 },
            });
      let completed = false;
      void work.then(() => {
        completed = true;
      });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(completed).toBe(true);
      expect(await work).toBe("fresh");
    },
  );

  it("runs one provider operation for concurrent misses of the same integration key", async () => {
    const gate = deferred();
    let executions = 0;
    const load = async () => {
      const attempt = ++executions;
      await gate.promise;
      return { attempt };
    };
    const cache = createCacheClient("weather");

    const first = cache.withCache("forecast:berlin", 60, load);
    const second = cache.withCache("forecast:berlin", 60, load);
    await vi.waitFor(() => expect(executions).toBeGreaterThan(0));
    gate.resolve();

    await expect(Promise.all([first, second])).resolves.toEqual([{ attempt: 1 }, { attempt: 1 }]);
    expect(executions).toBe(1);
  });

  it("keeps an integration cache fill alive for remaining callers when the owner disconnects", async () => {
    const gate = deferred();
    const firstController = new AbortController();
    const secondController = new AbortController();
    let executions = 0;
    let operationSignal: AbortSignal | undefined;
    const cache = createCacheClient("search-suggestions");
    const load = async (signal: AbortSignal) => {
      executions += 1;
      operationSignal = signal;
      await gate.promise;
      return { suggestions: ["complete"] };
    };

    const first = cache.withCache("berlin", 300, load, firstController.signal);
    const second = cache.withCache("berlin", 300, load, secondController.signal);
    await vi.waitFor(() => expect(operationSignal).toBeDefined());

    firstController.abort(new Error("first caller left"));

    await expect(first).rejects.toThrow("first caller left");
    expect(operationSignal?.aborted).toBe(false);
    gate.resolve();
    await expect(second).resolves.toEqual({ suggestions: ["complete"] });
    expect(executions).toBe(1);
    expect(sharedValues.get("int:search-suggestions:berlin")).toBe(
      JSON.stringify({ suggestions: ["complete"] }),
    );
  });

  it("removes a rejected integration flight so a later request can retry", async () => {
    let executions = 0;
    const cache = createCacheClient("weather");
    const load = async () => {
      executions += 1;
      if (executions === 1) throw new Error("provider unavailable");
      return "recovered";
    };

    await expect(cache.withCache("alerts", 60, load)).rejects.toThrow("provider unavailable");
    await expect(cache.withCache("alerts", 60, load)).resolves.toBe("recovered");
    expect(executions).toBe(2);
  });

  it("jitters longer integration-cache TTLs to avoid synchronized expiry", async () => {
    vi.spyOn(Math, "random").mockReturnValue(1);
    const cache = createCacheClient("weather");

    await cache.withCache("reference-data", 300, async () => "fresh");

    expect(sharedValues.get("int:weather:reference-data")).toBe(JSON.stringify("fresh"));
    expect(sharedTtls.get("int:weather:reference-data")).toBe(330);
  });

  it("returns degraded values without publishing them to the shared cache", async () => {
    const cache = createCacheClient("search-suggestions");
    const partial = { suggestions: ["available"], partial: true };

    await expect(
      cache.withCache(
        "berlin",
        300,
        async () => partial,
        undefined,
        (value) => !value.partial,
      ),
    ).resolves.toEqual(partial);

    expect(sharedValues.has("int:search-suggestions:berlin")).toBe(false);
  });

  it("evicts a previously cached degraded value when a cache policy rejects it", async () => {
    sharedValues.set(
      "int:search-suggestions:berlin",
      JSON.stringify({ suggestions: ["stale-partial"], partial: true }),
    );
    const cache = createCacheClient("search-suggestions");
    const load = vi.fn(async () => ({ suggestions: ["complete"], partial: false }));

    await expect(
      cache.withCache("berlin", 300, load, undefined, (value) => !value.partial),
    ).resolves.toEqual({ suggestions: ["complete"], partial: false });

    expect(redisMock.del).toHaveBeenCalledWith("int:search-suggestions:berlin");
    expect(load).toHaveBeenCalledTimes(1);
    expect(sharedValues.get("int:search-suggestions:berlin")).toBe(
      JSON.stringify({ suggestions: ["complete"], partial: false }),
    );
  });

  it("shares national RIS work only within the same setup and cache epoch", async () => {
    const { setup } = await import("../../../../integrations/live-transit-db-ris/index.js");
    const gate = deferred();
    let posts = 0;
    const http = fakeHttpClient(async ({ url }) => {
      const firstPair = ++posts <= 2;
      if (firstPair) await gate.promise;
      const west = url.includes("/emulated");
      return {
        positions: [
          {
            journeyID: firstPair ? "before" : "after",
            latitude: west ? 50 : 52.52,
            longitude: west ? 8 : 13.405,
          },
        ],
      };
    });
    function positions(clientId: string) {
      const ctx = createMockIntegrationContext({
        id: "live-transit-db-ris",
        config: { clientId, apiKey: "fake" },
        cache: createCacheClient("live-transit-db-ris"),
        http,
      });
      setup(ctx);
      const provider = ctx.registered.realtime[0];
      if (!provider?.getVehiclePositions) throw new Error("Missing RIS provider");
      return provider.getVehiclePositions.bind(provider);
    }
    const get = positions("first");
    const east = get([13, 52, 14, 53]);
    const west = get([7, 49, 9, 51]);
    try {
      await vi.waitFor(() => expect(posts).toBe(2));
      await cacheInvalidation.invalidate(["int:overlay-live-transit:*"], async () => {});
      const fresh = Promise.all([get([13, 52, 14, 53]), positions("second")([13, 52, 14, 53])]);
      await vi.waitFor(() => expect(posts).toBe(6));
      expect((await fresh)[0].data).toMatchObject([{ tripId: "ris:after" }]);
    } finally {
      gate.resolve();
    }
    expect((await east).data).toMatchObject([{ positionKind: "observed", lng: 13.405 }]);
    expect((await west).data).toMatchObject([{ positionKind: "interpolated", lng: 8 }]);
    await get([13, 52, 14, 53]);
    expect(posts).toBe(8);
    expect(sharedTtls.size).toBe(0);
  });

  it("shares a cold marine grid cell and returns each caller's coordinates on cold and warm reads", async () => {
    const { setup } = await import("../../../../integrations/knowledge-marine-weather/index");
    const { marineFixture } = await import(
      "../../../../integrations/knowledge-marine-weather/__fixtures__/models"
    );
    const { default: manifest } = await import(
      "../../../../integrations/knowledge-marine-weather/manifest.json"
    );
    const ctx = createMockIntegrationContext({ cache: createCacheClient("marine-test") });
    ctx.manifest.dataSources = structuredClone(
      manifest.dataSources,
    ) as typeof ctx.manifest.dataSources;
    setup(ctx);
    const handler = ctx.registered.routes.find((r) => r.path === "/marine")?.handler;
    if (!handler) throw new Error("Missing marine route");
    const fetch = vi.fn(async () => Response.json(marineFixture()));
    vi.stubGlobal("fetch", fetch);
    const request = async (lat: number) => {
      const { reply, result } = createRecordingReply();
      await handler(routeRequest({ query: { lat: String(lat), lng: "8" } }), reply);
      expect(result.status).toBe(200);
      return result.body;
    };
    // A standard host cache fill adds jitter. Forecasts have a fixed
    // maximum age even when that jitter would lengthen the TTL.
    vi.spyOn(Math, "random").mockReturnValue(0.99);
    const [first, second] = await Promise.all([request(54.001), request(54.002)]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect([...sharedTtls.values()]).toEqual([1800]);
    expect(first).toMatchObject({ location: { lat: 54.001, lng: 8 } });
    expect(second).toMatchObject({ location: { lat: 54.002, lng: 8 } });
    const captured = {
      fieldContributors: {
        "current.wave": [
          { sourceId: "open-meteo-marine" },
          { sourceId: "open-meteo-marine-mfwam", name: manifest.dataSources[1]?.name },
        ],
      },
    };
    expect(first).toMatchObject(captured);
    expect(second).toMatchObject(captured);
    ctx.manifest.dataSources = [];
    expect(await request(54.003)).toMatchObject({ ...captured, location: { lat: 54.003, lng: 8 } });
    ctx.manifest.dataSources = structuredClone(
      manifest.dataSources,
    ) as typeof ctx.manifest.dataSources;
    expect(fetch).toHaveBeenCalledTimes(1);
    await request(54.1);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("performs one upstream GET for concurrent HTTP-cache misses", async () => {
    const gate = deferred();
    let fetches = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const attempt = ++fetches;
        await gate.promise;
        return new Response(JSON.stringify({ attempt }), {
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
    const http = createHttpClient(createNoopLogger());

    const first = http.get<{ attempt: number }>("https://weather.test/forecast", {
      cache: { ttl: 60 },
    });
    const second = http.get<{ attempt: number }>("https://weather.test/forecast", {
      cache: { ttl: 60 },
    });
    await vi.waitFor(() => expect(fetches).toBeGreaterThan(0));
    gate.resolve();

    await expect(Promise.all([first, second])).resolves.toEqual([{ attempt: 1 }, { attempt: 1 }]);
    expect(fetches).toBe(1);
  });

  it("rejects every waiter of a shared HTTP-cache miss with the same status error", async () => {
    const gate = deferred();
    let fetches = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        fetches += 1;
        await gate.promise;
        return new Response("{}", {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "5" },
        });
      }),
    );
    const http = createHttpClient(createNoopLogger());

    const first = http.get("https://weather.test/limited", { cache: { ttl: 60 } });
    const second = http.get("https://weather.test/limited", { cache: { ttl: 60 } });
    await vi.waitFor(() => expect(fetches).toBe(1));
    gate.resolve();

    const [a, b] = await Promise.allSettled([first, second]);
    expect(a).toMatchObject({
      status: "rejected",
      reason: { name: "FetchJsonHttpError", status: 429, retryAfterMs: 5_000 },
    });
    expect(b).toMatchObject({ status: "rejected", reason: { status: 429 } });
    expect(fetches).toBe(1);
  });

  it("keeps shared HTTP work alive when only one waiting caller cancels", async () => {
    const gate = deferred();
    let fetches = 0;
    let upstreamSignal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        fetches += 1;
        upstreamSignal = init?.signal ?? undefined;
        await Promise.race([
          gate.promise,
          new Promise<never>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
              once: true,
            });
          }),
        ]);
        return new Response(JSON.stringify({ ok: true }), {
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
    const http = createHttpClient(createNoopLogger());
    const firstController = new AbortController();
    const secondController = new AbortController();

    const first = http.get("https://weather.test/forecast", {
      cache: { ttl: 60 },
      signal: firstController.signal,
    });
    const second = http.get("https://weather.test/forecast", {
      cache: { ttl: 60 },
      signal: secondController.signal,
    });
    await vi.waitFor(() => expect(fetches).toBeGreaterThan(0));
    firstController.abort(new Error("first caller left"));

    await expect(first).rejects.toThrow("first caller left");
    expect(upstreamSignal?.aborted).toBe(false);
    gate.resolve();
    await expect(second).resolves.toEqual({ ok: true });
    expect(fetches).toBe(1);
  });

  it("aborts shared HTTP work after its last waiting caller cancels", async () => {
    let upstreamSignal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            upstreamSignal = init?.signal ?? undefined;
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
              once: true,
            });
          }),
      ),
    );
    const http = createHttpClient(createNoopLogger());
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = http.get("https://weather.test/forecast", {
      cache: { ttl: 60 },
      signal: firstController.signal,
    });
    const second = http.get("https://weather.test/forecast", {
      cache: { ttl: 60 },
      signal: secondController.signal,
    });
    await vi.waitFor(() => expect(upstreamSignal).toBeDefined());

    firstController.abort(new Error("first caller left"));
    secondController.abort(new Error("second caller left"));

    await expect(first).rejects.toThrow("first caller left");
    await expect(second).rejects.toThrow("second caller left");
    await vi.waitFor(() => expect(upstreamSignal?.aborted).toBe(true));
  });

  it("bypasses coalescing rather than tracking more than the configured flight bound", async () => {
    const gate = deferred();
    const singleFlight = new BoundedSingleFlight(1);
    let secondKeyExecutions = 0;
    const firstKey = singleFlight.run("first", async () => {
      await gate.promise;
      return "first";
    });
    const secondKeyA = singleFlight.run("second", async () => {
      secondKeyExecutions += 1;
      await gate.promise;
      return "second";
    });
    const secondKeyB = singleFlight.run("second", async () => {
      secondKeyExecutions += 1;
      await gate.promise;
      return "second";
    });
    await vi.waitFor(() => expect(secondKeyExecutions).toBe(2));
    gate.resolve();

    await expect(Promise.all([firstKey, secondKeyA, secondKeyB])).resolves.toEqual([
      "first",
      "second",
      "second",
    ]);
  });
});

describe("geocoder suggestion shared cache ownership", () => {
  it.each(["survivor", "all-cancelled"] as const)(
    "preserves owner cancellation semantics with a real Entur adapter: %s",
    async (mode) => {
      let downstreamSignal: AbortSignal | undefined;
      let release!: () => void;
      const started = deferred();
      const fetch = vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((resolve) => {
            downstreamSignal = init?.signal ?? undefined;
            release = () => resolve(Response.json(geocoderCollection([])));
            started.resolve();
          }),
      );
      vi.stubGlobal("fetch", fetch);
      const geocodingCtx = createMockIntegrationContext({
        id: "geocoding-entur",
        manifest: enturGeocodingManifest as never,
        http: createHttpClient(createNoopLogger()),
      });
      setupEnturGeocoding(geocodingCtx);
      const provider = required(geocodingCtx.registered.searchSuggestions[0]);
      const cache = createCacheClient("search-suggestions");
      const load = (signal: AbortSignal) =>
        runWithProviderDeadline(
          (context) => provider.searchSuggestions({ query: "Oslo", lang: "en", limit: 8 }, context),
          { signal, timeoutMs: 1_000 },
        );
      const firstController = new AbortController();
      const secondController = new AbortController();
      const first = cache.withCache("oslo", 300, load, firstController.signal);
      const second = cache.withCache("oslo", 300, load, secondController.signal);
      const firstOutcome = first.catch((error: Error) => error);
      const secondOutcome = second.catch((error: Error) => error);
      await started.promise;
      try {
        firstController.abort(new Error("first caller left"));
        expect(await firstOutcome).toMatchObject({ message: "first caller left" });
        expect(downstreamSignal?.aborted).toBe(false);
        if (mode === "all-cancelled") {
          secondController.abort(new Error("second caller left"));
          expect(await secondOutcome).toMatchObject({ message: "second caller left" });
          expect(downstreamSignal?.aborted).toBe(true);
          expect(sharedValues.has("int:search-suggestions:oslo")).toBe(false);
        } else {
          release();
          await expect(second).resolves.toMatchObject({ suggestions: [] });
          expect(
            JSON.parse(sharedValues.get("int:search-suggestions:oslo") ?? "null"),
          ).toMatchObject({ suggestions: [] });
        }
        expect(fetch).toHaveBeenCalledTimes(1);
      } finally {
        release();
        await Promise.all([firstOutcome, secondOutcome]);
      }
      if (mode === "all-cancelled") {
        fetch.mockImplementationOnce(async () => Response.json(geocoderCollection([])));
        await expect(cache.withCache("oslo", 300, load)).resolves.toMatchObject({
          suggestions: [],
        });
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(JSON.parse(sharedValues.get("int:search-suggestions:oslo") ?? "null")).toMatchObject(
          { suggestions: [] },
        );
      }
    },
  );
});

describe("without Redis", () => {
  it("starts new work after local invalidation instead of joining the old flight", async () => {
    vi.resetModules();
    vi.doMock("../redis", () => ({ redis: null }));
    try {
      const { createCacheClient: createLocalCache } = await import("../integration-clients");
      const { cacheInvalidation: localInvalidation } = await import(
        "../services/cache-invalidation"
      );
      const cache = createLocalCache("local-clear-race");
      const gate = deferred();
      let attempts = 0;
      const load = async () => {
        if (++attempts === 1) {
          await gate.promise;
          return "old";
        }
        return "fresh";
      };
      const first = cache.withCache("value", 60, load);
      await vi.waitFor(() => expect(attempts).toBe(1));
      await localInvalidation.invalidate(["int:local-clear-race:*"], async () => undefined);
      const second = cache.withCache("value", 60, load);
      try {
        await vi.waitFor(() => expect(attempts).toBe(2));
        await expect(second).resolves.toBe("fresh");
      } finally {
        gate.resolve();
        await Promise.all([first, second]);
      }
    } finally {
      vi.doUnmock("../redis");
      vi.resetModules();
    }
  });
});

describe("acquisition-scoped cache writers", () => {
  it("rejects derived writes from before a clear and retains a fixed integration scope", async () => {
    const cache = createCacheClient("derived");
    const writer = await cache.captureWriter?.();
    if (!writer) throw new Error("managed cache writer missing");
    await writer.set("route", "before", 60);
    expect(await cache.get("route")).toBe("before");
    await cacheInvalidation.invalidate(["int:derived:*"], async () => {
      sharedValues.delete("int:derived:route");
    });
    await writer.set("route", "late", 60);
    expect(await cache.get("route")).toBeNull();
    const current = await cache.captureWriter?.();
    await current?.set("route", "fresh", 30);
    expect(await cache.get("route")).toBe("fresh");
    expect(sharedTtls.get("int:derived:route")).toBe(30);
  });

  it("never recaptures authorization after a failed epoch capture", async () => {
    const cache = createCacheClient("failed-capture");
    redisMock.get.mockRejectedValueOnce(new Error("Redis unavailable"));
    const writer = await cache.captureWriter?.();
    if (!writer) throw new Error("managed cache writer missing");
    await writer.set("route", "late", 60);
    expect(await cache.get("route")).toBeNull();
    expect(redisMock.eval).not.toHaveBeenCalled();
  });
});

it("retiring Swiss A leaves an identical shared acquisition alive for Swiss B", async () => {
  const gate = deferred();
  const quota = vi.fn(async () => ({ allowed: true, remaining: {}, retryAt: null }));
  const runtime = {
    read: async () => ({ state: "miss" as const }),
    write: async () => {},
    acquireLease: async () => ({ token: "test" }),
    releaseLease: async () => {},
    consumeQuota: quota,
  };
  const cache = createCacheClient("swiss-shared-retirement");
  const http = createHttpClient(createNoopLogger());
  const options = {
    config: { apiKey: "same-key" },
    contributors: {},
    http,
    cache,
    upstreamRuntime: runtime,
  };
  const first = createSwissTransitClient(options);
  const second = createSwissTransitClient(options);
  let acquisitionSignal: AbortSignal | null | undefined;
  const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
    acquisitionSignal = init?.signal;
    await gate.promise;
    return Response.json({ generation: "shared" });
  });
  vi.stubGlobal("fetch", fetch);
  const run = vi.spyOn(BoundedSingleFlight.prototype, "run");
  const request = { evu: "SBBP", operationDate: "2025-02-03", trainNumber: "419" };
  const pendingA = first.fetchSwissFormationJourney(request);
  const rejectedA = expect(pendingA).rejects.toThrow(/retired/);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  const pendingB = second.fetchSwissFormationJourney(request);
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  await first.dispose();
  await rejectedA;
  expect(acquisitionSignal?.aborted).toBe(false);
  gate.resolve();
  expect(await pendingB).toEqual({ generation: "shared" });
  expect(fetch).toHaveBeenCalledOnce();
  expect(quota).toHaveBeenCalledOnce();
  await second.dispose();
});

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing required Entur test fixture");
  return value;
}

// These integration ownership regressions use the real host HTTP/cache implementations.
const enturVehicle = {
  vehicleId: "test-vehicle",
  lastUpdated: "2026-10-19T07:00:00Z",
  mode: "BUS",
  location: { latitude: 60, longitude: 10 },
};
function enturStopGeocoderResult() {
  return {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        geometry: { type: "Point", coordinates: [10, 60] },
        properties: {
          id: "NSR:StopPlace:1",
          names: { default: "Stop", display: "Stop, Oslo" },
          layer: "stopPlace",
          source: "nsr",
        },
      },
    ],
    metadata: {
      query: { limit: 1, lang: "en" },
      resultCount: 1,
      timestamp: "2026-10-19T10:00:00Z",
    },
  };
}
function enturContext(
  kind: "transit" | "live",
  name: string,
  cache = createCacheClient("entur-runtime"),
) {
  const manifest = structuredClone(kind === "transit" ? enturTransitManifest : enturLiveManifest);
  for (const source of manifest.dataSources) source.name = name;
  const ctx = createMockIntegrationContext({
    id: manifest.id,
    manifest: manifest as never,
    config: {
      clientName: `${name}-client`,
      journeyPlannerEndpoint: `https://${name}.test/graphql`,
      vehiclesEndpoint: `https://${name}.test/vehicles`,
      geocoderEndpoint: `https://${name}.test/geocoder`,
      nsrEndpoint: `https://${name}.test/nsr`,
    },
    http: createHttpClient(createNoopLogger()),
    cache,
  });
  Object.assign(ctx, {
    upstreamRuntime: {
      admitSharedRequest: async () => ({ allowed: true }),
      deferSharedRequests: async () => {},
    },
  });
  const retire: Array<() => Promise<void>> = [];
  ctx.onShutdown = (cleanup) => {
    retire.push(cleanup);
  };
  return {
    ctx,
    retire: async () => {
      for (const cleanup of retire) await cleanup();
    },
    setup: () => (kind === "transit" ? setupEnturTransit : setupEnturLive)(ctx),
  };
}

describe("Entur setup ownership through host clients", () => {
  it.each(["transit", "live"] as const)(
    "retained %s A keeps its endpoint, identity and immutable receipt after B setup",
    async (kind) => {
      const fetch = vi.fn(async (_url: string, _init?: RequestInit) =>
        Response.json(
          kind === "live" ? { data: { vehicles: [enturVehicle] } } : enturStopGeocoderResult(),
        ),
      );
      vi.stubGlobal("fetch", fetch);
      const a = enturContext(kind, "a");
      a.setup();
      const b = enturContext(kind, "b");
      b.setup();
      required(required(a.ctx.manifest.dataSources)[0]).name = "mutated";
      const result =
        kind === "live"
          ? await required(a.ctx.registered.realtime[0]?.getVehiclePositions)([4, 57, 32, 71.5])
          : await required(a.ctx.registered.transit[0]?.searchStopsByName)("Stop", 1);
      expect(String(fetch.mock.calls[0]?.[0])).toBe(
        kind === "live"
          ? "https://a.test/vehicles"
          : "https://a.test/geocoder/v3/autocomplete?q=Stop&limit=1&layers=stopPlace&sources=nsr&countries=no&multimodal=parent",
      );
      expect(new Headers((callArg(fetch, 0, 1) as RequestInit).headers).get("ET-Client-Name")).toBe(
        "a-client",
      );
      expect(result.data[0]?.contributors?.[0]?.name).toBe("a");
      await a.retire();
      await b.retire();
    },
  );
  it("in-flight live A completion keeps A receipt after B setup", async () => {
    const gate = deferred();
    const fetch = vi.fn(async () => {
      await gate.promise;
      return Response.json({ data: { vehicles: [enturVehicle] } });
    });
    vi.stubGlobal("fetch", fetch);
    const a = enturContext("live", "a");
    a.setup();
    const pending = required(a.ctx.registered.realtime[0]?.getVehiclePositions)([4, 57, 32, 71.5]);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    const b = enturContext("live", "b");
    b.setup();
    gate.resolve();
    expect((await pending).data[0]?.contributors?.[0]?.name).toBe("a");
    await a.retire();
    await b.retire();
  });
  it("rejects denied sources and retained post-dispose calls before network", async () => {
    const fetch = vi.fn(async () => Response.json({ data: { vehicles: [] } }));
    vi.stubGlobal("fetch", fetch);
    const a = enturContext("live", "a");
    a.setup();
    a.ctx.getDisallowedSourceIds = async () => new Set(["entur-live-vehicles"]);
    await expect(
      required(a.ctx.registered.realtime[0]?.getVehiclePositions)([4, 57, 32, 71.5]),
    ).rejects.toMatchObject({ kind: "policy" });
    a.ctx.getDisallowedSourceIds = async () => new Set();
    await a.retire();
    await expect(
      required(a.ctx.registered.realtime[0]?.getVehiclePositions)([4, 57, 32, 71.5]),
    ).rejects.toMatchObject({ kind: "abort" });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("failed detached setup cannot change the live A provider", async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ data: { vehicles: [enturVehicle] } }),
    );
    vi.stubGlobal("fetch", fetch);
    const a = enturContext("live", "a");
    a.setup();
    const b = enturContext("live", "b");
    b.ctx.config.vehiclesEndpoint = "http://invalid.test/vehicles";
    expect(b.setup).toThrow();
    const result = await required(a.ctx.registered.realtime[0]?.getVehiclePositions)([
      4, 57, 32, 71.5,
    ]);
    expect(String(fetch.mock.calls[0]?.[0])).toBe("https://a.test/vehicles");
    expect(result.data[0]?.contributors?.[0]?.name).toBe("a");
    await a.retire();
  });
  it("does not publish transit transport failure as cacheable empty stops", async () => {
    vi.stubGlobal("fetch", async () => new Response("unavailable", { status: 503 }));
    const a = enturContext("transit", "a");
    a.setup();
    await expect(
      required(a.ctx.registered.transit[0]?.getStopsNearby)(60, 10, 1000),
    ).rejects.toMatchObject({
      kind: "http",
      status: 503,
    });
    await a.retire();
  });
});

it("retired transit instances reject even methods with an immediate legitimate no-data branch", async () => {
  const a = enturContext("transit", "a");
  a.setup();
  await a.retire();
  await expect(
    required(a.ctx.registered.transit[0]?.getStopPlatforms)("entur:NSR:Quay:1"),
  ).rejects.toMatchObject({ kind: "abort" });
  await expect(
    required(a.ctx.registered.transit[0]?.getFacilities)("unsupported"),
  ).rejects.toMatchObject({
    kind: "abort",
  });
});

describe("Entur national snapshot through real host cache", () => {
  const bbox: [number, number, number, number] = [4, 57, 32, 71.5];
  it("retiring A cancels only its waiter while identical B completes one shared acquisition", async () => {
    const gate = deferred();
    let acquisitionSignal: AbortSignal | null | undefined;
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      acquisitionSignal = init?.signal;
      await gate.promise;
      return Response.json({ data: { situations: [] } });
    });
    vi.stubGlobal("fetch", fetch);
    const a = enturContext("live", "same");
    const b = enturContext("live", "same");
    a.setup();
    b.setup();
    const admission = vi.fn(async () => ({ allowed: true }));
    Object.assign(required(a.ctx.upstreamRuntime), { admitSharedRequest: admission });
    Object.assign(required(b.ctx.upstreamRuntime), { admitSharedRequest: admission });
    const run = vi.spyOn(BoundedSingleFlight.prototype, "run");
    const first = required(a.ctx.registered.realtime[0]?.getAlertsForBbox)(bbox);
    const firstOutcome = first.catch((error) => error);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    const second = required(b.ctx.registered.realtime[0]?.getAlertsForBbox)([10, 59, 11, 60]);
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    await a.retire();
    expect(await firstOutcome).toMatchObject({ message: "Entur live generation retired" });
    expect(acquisitionSignal?.aborted).toBe(false);
    gate.resolve();
    expect((await second).data).toEqual([]);
    expect(fetch).toHaveBeenCalledOnce();
    expect(admission).toHaveBeenCalledOnce();
    await b.retire();
  });
  it("reuses a shared snapshot across replicas without quota or timestamp renewal, then gates hits against live policy", async () => {
    const fetch = vi.fn(async () => Response.json({ data: { situations: [] } }));
    vi.stubGlobal("fetch", fetch);
    const a = enturContext("live", "same", createCacheClient("entur-replica"));
    a.setup();
    const first = await required(a.ctx.registered.realtime[0]?.getAlertsForBbox)(bbox);
    const b = enturContext("live", "same", createCacheClient("entur-replica"));
    b.setup();
    const admission = vi.fn(async () => ({ allowed: true }));
    Object.assign(required(b.ctx.upstreamRuntime), { admitSharedRequest: admission });
    const hit = await required(b.ctx.registered.realtime[0]?.getAlertsForBbox)([10, 59, 11, 60]);
    expect(hit.freshness.fetchedAt).toBe(first.freshness.fetchedAt);
    expect(fetch).toHaveBeenCalledOnce();
    expect(admission).not.toHaveBeenCalled();
    expect(
      [...sharedTtls.entries()].filter(([key]) => key.startsWith("int:entur-replica:")),
    ).toEqual([[expect.any(String), 15]]);
    b.ctx.getDisallowedSourceIds = async () => new Set(["entur-live-situations"]);
    await expect(
      required(b.ctx.registered.realtime[0]?.getAlertsForBbox)(bbox),
    ).rejects.toMatchObject({
      kind: "policy",
    });
    await a.retire();
    await b.retire();
  });
  it("keeps snapshots separate for config and captured receipt identities", async () => {
    const fetch = vi.fn(async () => Response.json({ data: { situations: [] } }));
    vi.stubGlobal("fetch", fetch);
    const a = enturContext("live", "same");
    a.setup();
    await required(a.ctx.registered.realtime[0]?.getAlertsForBbox)(bbox);
    const b = enturContext("live", "same");
    required(required(b.ctx.manifest.dataSources)[1]).name = "receipt-b";
    b.setup();
    await required(b.ctx.registered.realtime[0]?.getAlertsForBbox)(bbox);
    const c = enturContext("live", "same");
    c.ctx.config.journeyPlannerEndpoint = "https://other.test/graphql";
    c.setup();
    await required(c.ctx.registered.realtime[0]?.getAlertsForBbox)(bbox);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(
      [...sharedValues.keys()].filter((key) => key.startsWith("int:entur-runtime:")),
    ).toHaveLength(3);
    await a.retire();
    await b.retire();
    await c.retire();
  });
  it("does not cache provider failures and can acquire again", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(Response.json({ data: { situations: [] } }));
    vi.stubGlobal("fetch", fetch);
    const a = enturContext("live", "a");
    a.setup();
    await expect(
      required(a.ctx.registered.realtime[0]?.getAlertsForBbox)(bbox),
    ).rejects.toMatchObject({
      kind: "http",
      status: 503,
    });
    expect(
      [...sharedValues.keys()].filter((key) => key.startsWith("int:entur-runtime:")),
    ).toHaveLength(0);
    expect((await required(a.ctx.registered.realtime[0]?.getAlertsForBbox)(bbox)).data).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(2);
    await a.retire();
  });
  it.each([{ data: false }, { data: 0 }, { data: "malformed" }, { data: [] }])(
    "rejects malformed GraphQL data without caching it and acquires a later valid snapshot: %j",
    async (envelope) => {
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(Response.json(envelope))
        .mockResolvedValueOnce(Response.json({ data: { situations: [] } }));
      vi.stubGlobal("fetch", fetch);
      const a = enturContext("live", "a");
      a.setup();
      try {
        await expect(
          required(a.ctx.registered.realtime[0]?.getAlertsForBbox)(bbox),
        ).rejects.toMatchObject({ kind: "graphql" });
        expect(
          [...sharedValues.keys()].filter((key) => key.startsWith("int:entur-runtime:")),
        ).toHaveLength(0);
        const valid = await required(a.ctx.registered.realtime[0]?.getAlertsForBbox)(bbox);
        expect(valid.data).toEqual([]);
        expect(
          [...sharedValues.keys()].filter((key) => key.startsWith("int:entur-runtime:")),
        ).toHaveLength(1);
        const hit = await required(a.ctx.registered.realtime[0]?.getAlertsForBbox)([
          10, 59, 11, 60,
        ]);
        expect(hit.data).toEqual([]);
        expect(hit.freshness.fetchedAt).toBe(valid.freshness.fetchedAt);
        expect(fetch).toHaveBeenCalledTimes(2);
      } finally {
        await a.retire();
      }
    },
  );
  it("administrative clear during fill starts a fresh acquisition and fences the old cache write", async () => {
    const gate = deferred();
    const fetch = vi
      .fn()
      .mockImplementationOnce(async () => {
        await gate.promise;
        return Response.json({ data: { situations: [] } });
      })
      .mockResolvedValueOnce(Response.json({ data: { situations: [] } }));
    vi.stubGlobal("fetch", fetch);
    const a = enturContext("live", "a");
    a.setup();
    const old = required(a.ctx.registered.realtime[0]?.getAlertsForBbox)(bbox);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    await cacheInvalidation.invalidate(["int:entur-runtime:*"], async () => undefined);
    const fresh = await required(a.ctx.registered.realtime[0]?.getAlertsForBbox)(bbox);
    gate.resolve();
    await old;
    const hit = await required(a.ctx.registered.realtime[0]?.getAlertsForBbox)(bbox);
    expect(hit.freshness.fetchedAt).toBe(fresh.freshness.fetchedAt);
    expect(fetch).toHaveBeenCalledTimes(2);
    await a.retire();
  });
  it("policy revoked during acquisition cannot publish or fill a successful snapshot", async () => {
    const gate = deferred();
    const fetch = vi.fn(async () => {
      await gate.promise;
      return Response.json({ data: { situations: [] } });
    });
    vi.stubGlobal("fetch", fetch);
    const a = enturContext("live", "a");
    a.setup();
    const pending = required(a.ctx.registered.realtime[0]?.getAlertsForBbox)(bbox);
    const outcome = expect(pending).rejects.toMatchObject({ kind: "policy" });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    a.ctx.getDisallowedSourceIds = async () => new Set(["entur-live-situations"]);
    gate.resolve();
    await outcome;
    expect(
      [...sharedValues.keys()].filter((key) => key.startsWith("int:entur-runtime:")),
    ).toHaveLength(0);
    await a.retire();
  });
  it("retirement completes even when cache-hit policy lookup stalls", async () => {
    const a = enturContext("live", "a");
    a.setup();
    a.ctx.getDisallowedSourceIds = async () => new Promise(() => {});
    const pending = required(a.ctx.registered.realtime[0]?.getAlertsForBbox)(bbox);
    const outcome = expect(pending).rejects.toMatchObject({ kind: "abort" });
    await a.retire();
    await outcome;
  });
});

it("pending transit A and failed B setup cannot replace A's acquisition-time receipt or search filters", async () => {
  const gate = deferred();
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => {
    await gate.promise;
    return Response.json(enturStopGeocoderResult());
  });
  vi.stubGlobal("fetch", fetch);
  const a = enturContext("transit", "a");
  Object.assign(a.ctx.config, { boundaryCountry: "se", multiModal: "child" });
  a.setup();
  const pending = required(a.ctx.registered.transit[0]?.searchStopsByName)("Stop", 1);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  const b = enturContext("transit", "b");
  b.ctx.config.geocoderEndpoint = "http://invalid.test";
  expect(b.setup).toThrow();
  const c = enturContext("transit", "c");
  c.setup();
  a.ctx.config.boundaryCountry = "fi";
  required(required(a.ctx.manifest.dataSources)[0]).name = "mutated";
  gate.resolve();
  const result = await pending;
  expect(result.data[0]?.contributors?.[0]?.name).toBe("a");
  const requested = new URL(String(fetch.mock.calls[0]?.[0]));
  expect(requested.origin).toBe("https://a.test");
  expect(requested.searchParams.get("countries")).toBe("se");
  expect(requested.searchParams.get("multimodal")).toBe("child");
  await a.retire();
  await c.retire();
});

it.each(["transit", "live"] as const)(
  "%s rechecks source policy after awaiting acquisition before retaining rows",
  async (kind) => {
    let responseServed = false;
    let blocked = false;
    vi.stubGlobal("fetch", async () => {
      responseServed = true;
      return Response.json(
        kind === "live" ? { data: { vehicles: [enturVehicle] } } : enturStopGeocoderResult(),
      );
    });
    const a = enturContext(kind, "a");
    a.ctx.getDisallowedSourceIds = async () => {
      const denied = blocked;
      if (responseServed)
        queueMicrotask(() => {
          blocked = true;
        });
      return new Set(denied ? [kind === "live" ? "entur-live-vehicles" : "entur-geocoder"] : []);
    };
    a.setup();
    const pending =
      kind === "live"
        ? required(a.ctx.registered.realtime[0]?.getVehiclePositions)([4, 57, 32, 71.5])
        : required(a.ctx.registered.transit[0]?.searchStopsByName)("Stop", 1);
    await expect(pending).rejects.toMatchObject({ kind: "policy" });
    await a.retire();
  },
);
