import { performance } from "node:perf_hooks";
import type { CacheClient } from "@openmapx/integration-framework";
import { createMockIntegrationContext } from "@openmapx/integration-framework/testing";
import { describe, expect, it, vi } from "vitest";
import { createRideOrchestrator } from "../ride-hailing/orchestrator.js";
import { FEED_DOCUMENTS, SERVICE_TIME } from "./__fixtures__/feed.js";
import { FEED_PROBE_TIMEOUT_MS } from "./catalog.js";
import type { GofsFetchOptions } from "./feed.js";
import { setup } from "./index.js";
import { waitForGofsHydration } from "./readiness.js";

/** Every feed answers with a parseable discovery document, so probes pass. */
const stubFetch = vi.fn(async () => ({
  data: { en: { feeds: [{ name: "zones", url: "https://x/zones" }] } },
}));

const feeds = [
  { id: "example", name: "Example Taxi", url: "https://feed.example/gofs.json" },
  { id: "other", name: "Other Transit", url: "https://other.example/gofs.json" },
];

/** No upstream registry in these tests, only the operator's own feeds. */
function ctxWith(config: Record<string, unknown>, cache?: CacheClient) {
  return createMockIntegrationContext({
    id: "ride-gofs",
    config: { useUpstreamCatalog: false, ...config },
    cache,
  });
}

describe("ride-gofs setup", () => {
  it("registers one provider per resolved feed after activation", async () => {
    const ctx = ctxWith({ feeds });
    await setup(ctx, stubFetch);
    await vi.waitFor(() => {
      expect(ctx.registered.ride.map((p) => p.id)).toEqual(["gofs-example", "gofs-other"]);
    });
  });

  it("registers nothing when no feeds resolve", async () => {
    const ctx = ctxWith({});
    const info = vi.spyOn(ctx.log, "info");
    await setup(ctx, stubFetch);
    await vi.waitFor(() => expect(info).toHaveBeenCalled());
    expect(ctx.registered.ride).toEqual([]);
  });

  it("skips a feed with a non-http url", async () => {
    const ctx = ctxWith({
      feeds: [{ id: "bad", name: "Bad", url: "file:///etc/passwd" }, ...feeds],
    });
    await setup(ctx, stubFetch);
    await vi.waitFor(() => {
      expect(ctx.registered.ride.map((p) => p.id)).toEqual(["gofs-example", "gofs-other"]);
    });
  });

  it("skips a feed missing an id or url", async () => {
    const ctx = ctxWith({
      feeds: [{ name: "No id", url: "https://x.example/gofs.json" }, { id: "no-url" }],
    });
    const info = vi.spyOn(ctx.log, "info");
    await setup(ctx, stubFetch);
    await vi.waitFor(() => expect(info).toHaveBeenCalled());
    expect(ctx.registered.ride).toEqual([]);
  });

  it("drops a duplicate feed id rather than registering it twice", async () => {
    const ctx = ctxWith({ feeds: [feeds[0], { ...feeds[0], name: "Dup" }] });
    await setup(ctx, stubFetch);
    await vi.waitFor(() => {
      expect(ctx.registered.ride.map((p) => p.id)).toEqual(["gofs-example"]);
    });
  });
});

describe("GOFS non-blocking boot and resilience", () => {
  it("returns from setup in <50ms even when upstreams are slow or blackholed", async () => {
    const shutdowns: Array<() => Promise<void>> = [];
    const ctx = ctxWith({ useUpstreamCatalog: true, feeds });
    ctx.onShutdown = (fn) => shutdowns.push(fn);

    const t0 = performance.now();
    await setup(ctx, () => new Promise(() => {}));
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(50);
    expect(ctx.registered.ride).toEqual([]);
    for (const fn of shutdowns) await fn();
  });

  it("hydrates feeds only after onActivate and preserves healthy feeds when one hangs", async () => {
    vi.useFakeTimers();
    try {
      const activations: Array<() => void> = [];
      const shutdowns: Array<() => Promise<void>> = [];
      const ctx = ctxWith({
        feeds: [
          { id: "healthy-1", name: "Healthy 1", url: "https://h1.example/gofs.json" },
          { id: "hung", name: "Hung", url: "https://hung.example/gofs.json" },
          { id: "healthy-2", name: "Healthy 2", url: "https://h2.example/gofs.json" },
          { id: "healthy-3", name: "Healthy 3", url: "https://h3.example/gofs.json" },
        ],
      });
      ctx.onActivate = (fn) => activations.push(fn);
      ctx.onShutdown = (fn) => shutdowns.push(fn);

      const fetchJson = vi.fn(
        async (url: string, _headers?: Record<string, string>, options?: GofsFetchOptions) => {
          if (url.includes("hung.example")) {
            return new Promise((_resolve, reject) => {
              options?.signal?.addEventListener(
                "abort",
                () => reject(options.signal?.reason ?? new Error("aborted")),
                { once: true },
              );
            });
          }
          return { data: { en: { feeds: [{ name: "zones", url: "https://x/zones" }] } } };
        },
      );

      await setup(ctx, fetchJson);
      expect(fetchJson).not.toHaveBeenCalled();
      expect(ctx.registered.ride).toEqual([]);

      for (const activate of activations) activate();
      await vi.advanceTimersByTimeAsync(FEED_PROBE_TIMEOUT_MS + 10);

      expect(ctx.registered.ride.map((p) => p.id)).toEqual([
        "gofs-healthy-1",
        "gofs-healthy-2",
        "gofs-healthy-3",
      ]);

      for (const fn of shutdowns) await fn();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels in-flight background hydration on shutdown without late cache writes", async () => {
    const store = new Map<string, unknown>();
    const cacheSet = vi.fn(async (k: string, v: unknown) => {
      store.set(k, v);
    });
    const ctx = ctxWith(
      { useUpstreamCatalog: true, feeds },
      {
        get: async (k: string) => (store.get(k) ?? null) as never,
        set: cacheSet,
        del: async (k: string) => void store.delete(k),
        withCache: async <T>(_k: string, _t: number, fn: (signal: AbortSignal) => Promise<T>) =>
          fn(new AbortController().signal),
      },
    );

    const activations: Array<() => void> = [];
    const shutdowns: Array<() => Promise<void>> = [];
    ctx.onActivate = (fn) => activations.push(fn);
    ctx.onShutdown = (fn) => shutdowns.push(fn);

    let aborted = false;
    let resolveInFlight!: (value: unknown) => void;
    const fetchJson = vi.fn(
      (_url: string, _headers?: Record<string, string>, options?: GofsFetchOptions) =>
        new Promise((resolve) => {
          resolveInFlight = resolve;
          options?.signal?.addEventListener(
            "abort",
            () => {
              aborted = true;
            },
            { once: true },
          );
        }),
    );

    await setup(ctx, fetchJson);
    for (const activate of activations) activate();
    await vi.waitFor(() => expect(fetchJson).toHaveBeenCalledTimes(1));

    for (const fn of shutdowns) await fn();
    resolveInFlight({ systems: [{ Name: "Late", URL: "https://late.example/gofs.json" }] });
    await new Promise((r) => setImmediate(r));

    expect(aborted).toBe(true);
    expect(cacheSet).not.toHaveBeenCalled();
    expect(ctx.registered.ride).toEqual([]);
  });

  it("hydrates immediately from warm cache inside setup() in <50ms without network I/O", async () => {
    const store = new Map<string, unknown>([
      [
        "gofs:catalog:upstream",
        [
          { Name: "Cached One", URL: "https://cached1.example/gofs.json" },
          { Name: "Cached Dead", URL: "https://dead.example/gofs.json" },
        ],
      ],
      ["gofs:probe:v2:cached-one:anon", "live"],
      ["gofs:probe:v2:cached-dead:anon", "unavailable"],
      ["gofs:probe:v2:example:anon", "live"],
    ]);
    const cache: CacheClient = {
      get: async <T>(k: string) => (store.get(k) ?? null) as T | null,
      set: async (k: string, v: unknown) => void store.set(k, v),
      del: async (k: string) => void store.delete(k),
      withCache: async <T>(_k: string, _t: number, fn: (signal: AbortSignal) => Promise<T>) =>
        fn(new AbortController().signal),
    };
    const shutdowns: Array<() => Promise<void>> = [];
    const ctx = ctxWith({ useUpstreamCatalog: true, feeds: [feeds[0]] }, cache);
    ctx.onShutdown = (fn) => shutdowns.push(fn);
    const fetchJson = vi.fn(async () => {
      throw new Error("should not call network on warm cache");
    });

    const t0 = performance.now();
    await setup(ctx, fetchJson);
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(50);
    expect(fetchJson).not.toHaveBeenCalled();
    expect(ctx.registered.ride.map((p) => p.id)).toEqual(["gofs-cached-one", "gofs-example"]);
    for (const fn of shutdowns) await fn();
  });

  it("awaits in-flight cold-start hydration on ride requests so callers get live feeds instead of empty", async ({
    onTestFinished,
  }) => {
    vi.setSystemTime(new Date(SERVICE_TIME));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const shutdowns: Array<() => Promise<void>> = [];
    const gofsCtx = ctxWith({
      feeds: [{ id: "example", name: "Example Taxi", url: "https://feed.example/gofs.json" }],
    });
    gofsCtx.onShutdown = (fn) => shutdowns.push(fn);

    let releaseDiscovery!: (value: unknown) => void;
    const fetchJson = vi.fn((url: string) => {
      const base = url.replace(/\?.*/, "");
      if (base === "https://feed.example/gofs.json" && !releaseDiscovery) {
        return new Promise((resolve) => {
          releaseDiscovery = resolve;
        });
      }
      if (base in FEED_DOCUMENTS) return Promise.resolve(FEED_DOCUMENTS[base]);
      return Promise.reject(new Error(`404 ${base}`));
    });

    await setup(gofsCtx, fetchJson);
    // Provider is not registered yet because initial discovery is still in flight.
    expect(gofsCtx.registered.ride).toEqual([]);

    const orchestratorCtx = createMockIntegrationContext({ id: "ride-hailing", config: {} });
    orchestratorCtx.getIntegrationsByDomain = ((domain: string) =>
      domain === "ride-hailing"
        ? [{ id: "ride-gofs", providers: new Map([["ride-hailing", gofsCtx.registered.ride]]) }]
        : []) as typeof orchestratorCtx.getIntegrationsByDomain;

    const orchestrator = createRideOrchestrator(orchestratorCtx);
    const listingPromise = orchestrator.listProviders({
      pickup: [-73.57, 45.5],
      dropoff: [-73.57, 45.5],
    });
    const resolvedProviderPromise = orchestrator.resolveProvider("gofs-example");

    await vi.waitFor(() => expect(releaseDiscovery).toBeTypeOf("function"));
    releaseDiscovery(FEED_DOCUMENTS["https://feed.example/gofs.json"]);

    const [listing, resolvedProvider] = await Promise.all([
      listingPromise,
      resolvedProviderPromise,
    ]);
    expect(listing.providers.map((p) => p.id)).toEqual(["gofs-example"]);
    expect(resolvedProvider?.id).toBe("gofs-example");

    for (const fn of shutdowns) await fn();
  });

  it("offers feeds as they answer and defaults to the first configured one", async ({
    onTestFinished,
  }) => {
    vi.setSystemTime(new Date(SERVICE_TIME));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const gofsCtx = ctxWith({
      feeds: [
        { id: "first", name: "First", url: "https://first.example/gofs.json" },
        { id: "second", name: "Second", url: "https://second.example/gofs.json" },
      ],
    });
    const discovery = FEED_DOCUMENTS["https://feed.example/gofs.json"];
    let answerFirst!: (value: unknown) => void;
    const firstAnswer = new Promise((resolve) => {
      answerFirst = resolve;
    });
    await setup(gofsCtx, async (url) => {
      if (url === "https://first.example/gofs.json") return firstAnswer;
      if (url === "https://second.example/gofs.json") return discovery;
      const document = FEED_DOCUMENTS[url.replace(/\?.*/, "")];
      if (!document) throw new Error(`404 ${url}`);
      return document;
    });

    const orchestratorCtx = createMockIntegrationContext({ id: "ride-hailing", config: {} });
    orchestratorCtx.getIntegrationsByDomain = ((domain: string) =>
      domain === "ride-hailing"
        ? [{ id: "ride-gofs", providers: new Map([["ride-hailing", gofsCtx.registered.ride]]) }]
        : []) as typeof orchestratorCtx.getIntegrationsByDomain;
    const orchestrator = createRideOrchestrator(orchestratorCtx);
    const list = async () => {
      const listing = await orchestrator.listProviders(
        { pickup: [-73.57, 45.5] },
        { hydrationWaitMs: 0 },
      );
      return { ids: listing.providers.map((p) => p.id), default: listing.defaultProvider };
    };

    await vi.waitFor(() => expect(gofsCtx.registered.ride).toHaveLength(1));
    expect(await list()).toEqual({ ids: ["gofs-second"], default: "gofs-second" });

    answerFirst(discovery);
    await vi.waitFor(() => expect(gofsCtx.registered.ride).toHaveLength(2));
    expect(await list()).toEqual({ ids: ["gofs-first", "gofs-second"], default: "gofs-first" });
  });

  it("respects caller abort and bounded timeout when cold-start hydration hangs", async () => {
    const shutdowns: Array<() => Promise<void>> = [];
    const gofsCtx = ctxWith({ feeds });
    gofsCtx.onShutdown = (fn) => shutdowns.push(fn);

    await setup(gofsCtx, () => new Promise(() => {}));

    const orchestratorCtx = createMockIntegrationContext({ id: "ride-hailing", config: {} });
    orchestratorCtx.getIntegrationsByDomain = ((domain: string) =>
      domain === "ride-hailing"
        ? [{ id: "ride-gofs", providers: new Map([["ride-hailing", gofsCtx.registered.ride]]) }]
        : []) as typeof orchestratorCtx.getIntegrationsByDomain;
    const orchestrator = createRideOrchestrator(orchestratorCtx);

    // Caller abort rejects immediately without waiting for timeout.
    const caller = new AbortController();
    const abortedReq = orchestrator.listProviders(
      { pickup: [-73.57, 45.5] },
      { signal: caller.signal, hydrationWaitMs: 5_000 },
    );
    caller.abort(new Error("caller disconnected"));
    await expect(abortedReq).rejects.toThrow("caller disconnected");

    // Bounded wait fails open cleanly when upstream is blackholed.
    const t0 = performance.now();
    const listing = await orchestrator.listProviders(
      { pickup: [-73.57, 45.5] },
      { hydrationWaitMs: 30 },
    );
    expect(performance.now() - t0).toBeLessThan(500);
    expect(listing.providers).toEqual([]);

    // Direct waiter also returns promptly on bounded timeout.
    await expect(waitForGofsHydration({ timeoutMs: 10 })).resolves.toBeUndefined();

    for (const fn of shutdowns) await fn();
  });
});
