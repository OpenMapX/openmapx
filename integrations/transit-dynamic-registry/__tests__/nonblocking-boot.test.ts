import { performance } from "node:perf_hooks";
import type { UpstreamRuntime } from "@openmapx/integration-framework";
import {
  fakeHttpClient as baseFakeHttpClient,
  createMockIntegrationContext,
  installHostCapabilities,
} from "@openmapx/integration-framework/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTransitOrchestrator } from "../../transit/orchestrator.js";
import { setup } from "../index.js";
import { waitForDynamicRegistryHydration } from "../readiness.js";
import { registry } from "../registry.js";
import { REGISTRY_CACHE_KEY, type RegistryEntry } from "../registry-types.js";

const fakeHttpClient = baseFakeHttpClient;

const PEATUS_JSON = {
  name: "Peatus",
  type: { otpGraphQl: {} },
  coverage: { realtimeCoverage: { region: ["EE"] } },
  options: { endpoint: "https://api.peatus.ee/routing/v1/routers/estonia/" },
  attribution: { name: "Peatus", homepage: "https://www.peatus.ee" },
};

const OEBB_JSON = {
  name: "ÖBB",
  type: { hafasMgate: {} },
  coverage: { realtimeCoverage: { region: ["AT"] } },
  options: { endpoint: "https://fahrplan.oebb.at/bin/mgate.exe" },
};

const CACHED_OEBB: RegistryEntry = {
  id: "at/oebb-hafas-mgate",
  slug: "oebb",
  prefix: "oebb:",
  name: "ÖBB",
  protocol: "hafasMgate",
  supportedLanguages: ["de"],
  options: { endpoint: "https://fahrplan.oebb.at/bin/mgate.exe" },
  coverage: { bbox: [9.53, 46.37, 17.16, 49.02], tiers: [] },
  attribution: { name: "ÖBB" },
};

function memoryCache(initial?: Record<string, unknown>) {
  const store = new Map<string, unknown>(Object.entries(initial ?? {}));
  const set = vi.fn(async (key: string, value: unknown) => {
    store.set(key, value);
  });
  return {
    store,
    set,
    cache: {
      get: async <T>(key: string): Promise<T | null> => (store.get(key) as T) ?? null,
      set,
      del: async (key: string) => void store.delete(key),
      withCache: async <T>(_key: string, _ttl: number, fn: (signal: AbortSignal) => Promise<T>) =>
        fn(new AbortController().signal),
    },
  };
}

afterEach(() => {
  registry.stopRefresh();
});

describe("transit-dynamic-registry non-blocking boot", () => {
  it("returns from setup in <50ms on cold cache even when upstreams hang", async () => {
    const shutdowns: Array<() => Promise<void>> = [];
    const http = fakeHttpClient(() => new Promise(() => {}));
    const ctx = createMockIntegrationContext({
      id: "transit-dynamic-registry",
      http,
    });
    ctx.onShutdown = (fn) => shutdowns.push(fn);

    const t0 = performance.now();
    await setup(ctx);
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(50);
    expect(ctx.registered.transit).toEqual([]);
    for (const fn of shutdowns) await fn();
  });

  it("defers remote hydration until onActivate and populates providers once upstream answers", async () => {
    const { cache, store } = memoryCache();
    const activations: Array<() => void> = [];
    const shutdowns: Array<() => Promise<void>> = [];
    let releaseListing!: (value: unknown) => void;
    const http = fakeHttpClient(({ url }) => {
      if (url.includes("data.jsdelivr.com")) {
        return new Promise((resolve) => {
          releaseListing = resolve;
        });
      }
      return OEBB_JSON;
    });
    const ctx = createMockIntegrationContext({
      id: "transit-dynamic-registry",
      http,
      cache,
    });
    ctx.onActivate = (fn) => activations.push(fn);
    ctx.onShutdown = (fn) => shutdowns.push(fn);

    await setup(ctx);
    expect(http.calls).toHaveLength(0);
    expect(ctx.registered.transit).toEqual([]);

    for (const activate of activations) activate();
    await vi.waitFor(() => expect(http.calls).toHaveLength(1));

    releaseListing({ files: [{ name: "/data/at/oebb-hafas-mgate.json" }] });
    await vi.waitFor(() => expect(ctx.registered.transit).toHaveLength(1));

    expect(ctx.registered.transit[0]?.id).toBe("dyn:at/oebb-hafas-mgate");
    expect(registry.findByPrefix("oebb:")?.id).toBe("at/oebb-hafas-mgate");
    expect(store.has(REGISTRY_CACHE_KEY)).toBe(true);

    for (const fn of shutdowns) await fn();
  });

  it("hydrates immediately from warm cache during setup without touching the network", async () => {
    const { cache } = memoryCache({ [REGISTRY_CACHE_KEY]: [CACHED_OEBB] });
    const shutdowns: Array<() => Promise<void>> = [];
    const http = fakeHttpClient(() => {
      throw new Error("should not call network on warm cache");
    });
    const ctx = createMockIntegrationContext({
      id: "transit-dynamic-registry",
      http,
      cache,
    });
    ctx.onShutdown = (fn) => shutdowns.push(fn);

    await setup(ctx);

    expect(http.calls).toHaveLength(0);
    expect(ctx.registered.transit.map((p) => p.id)).toEqual(["dyn:at/oebb-hafas-mgate"]);
    for (const fn of shutdowns) await fn();
  });

  it("cancels in-flight background hydration on shutdown without late cache writes", async () => {
    const { cache, set } = memoryCache();
    const activations: Array<() => void> = [];
    const shutdowns: Array<() => Promise<void>> = [];
    let aborted = false;
    let resolveListing!: (value: unknown) => void;
    const http = fakeHttpClient(({ options }) => {
      return new Promise((resolve) => {
        resolveListing = resolve;
        options?.signal?.addEventListener(
          "abort",
          () => {
            aborted = true;
          },
          { once: true },
        );
      });
    });
    const ctx = createMockIntegrationContext({
      id: "transit-dynamic-registry",
      http,
      cache,
    });
    ctx.onActivate = (fn) => activations.push(fn);
    ctx.onShutdown = (fn) => shutdowns.push(fn);

    await setup(ctx);
    for (const activate of activations) activate();
    await vi.waitFor(() => expect(http.calls).toHaveLength(1));

    for (const fn of shutdowns) await fn();
    resolveListing({ files: [{ name: "/data/at/oebb-hafas-mgate.json" }] });
    await new Promise((r) => setImmediate(r));

    expect(aborted).toBe(true);
    expect(set).not.toHaveBeenCalled();
    expect(ctx.registered.transit).toEqual([]);
  });

  it("awaits in-flight cold-start hydration on transit requests so callers get populated dynamic results", async () => {
    const shutdowns: Array<() => Promise<void>> = [];
    let releaseListing!: (value: unknown) => void;
    const http = fakeHttpClient(({ url, method }) => {
      if (url.includes("data.jsdelivr.com")) {
        return new Promise((resolve) => {
          releaseListing = resolve;
        });
      }
      if (url.includes("peatus-otp.json")) return PEATUS_JSON;
      if (method === "postText") {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            data: {
              stops: [
                {
                  gtfsId: "EE:1",
                  name: "Tallinn Balti jaam",
                  lat: 59.44,
                  lon: 24.737,
                  vehicleMode: "RAIL",
                  platformCode: null,
                  parentStation: null,
                },
              ],
            },
          }),
        };
      }
      return {};
    });
    const dynCtx = createMockIntegrationContext({
      id: "transit-dynamic-registry",
      http,
    });
    installHostCapabilities(dynCtx, {
      upstreamRuntime: {
        admitSharedRequest: vi.fn(async () => ({ allowed: true, remaining: null })),
        deferSharedRequests: vi.fn(async () => {}),
      } as unknown as UpstreamRuntime,
    });
    dynCtx.onShutdown = (fn) => shutdowns.push(fn);

    await setup(dynCtx);
    expect(dynCtx.registered.transit).toEqual([]);

    const transitCtx = createMockIntegrationContext({ id: "transit" });
    transitCtx.getIntegrationsByDomain = ((domain: string) =>
      domain === "transit"
        ? [
            {
              id: "transit-dynamic-registry",
              manifest: { id: "transit-dynamic-registry", domains: ["transit"], dataSources: [] },
              providers: new Map([["transit", dynCtx.registered.transit]]),
            },
          ]
        : []) as unknown as typeof transitCtx.getIntegrationsByDomain;

    const orchestrator = createTransitOrchestrator(transitCtx);
    const searchPromise = orchestrator.searchByName("Tallinn", 5);

    await vi.waitFor(() => expect(releaseListing).toBeTypeOf("function"));
    releaseListing({ files: [{ name: "/data/ee/peatus-otp.json" }] });

    const result = await searchPromise;
    expect(result.data).toEqual([
      expect.objectContaining({
        id: "peatus:EE:1",
        name: "Tallinn Balti jaam",
        provider: "peatus",
      }),
    ]);

    for (const fn of shutdowns) await fn();
  });

  it("respects caller abort and bounded timeout when dynamic registry hydration hangs", async () => {
    const shutdowns: Array<() => Promise<void>> = [];
    const http = fakeHttpClient(() => new Promise(() => {}));
    const dynCtx = createMockIntegrationContext({
      id: "transit-dynamic-registry",
      http,
    });
    dynCtx.onShutdown = (fn) => shutdowns.push(fn);

    await setup(dynCtx);

    const transitCtx = createMockIntegrationContext({ id: "transit" });
    transitCtx.getIntegrationsByDomain = ((domain: string) =>
      domain === "transit"
        ? [
            {
              id: "transit-dynamic-registry",
              manifest: { id: "transit-dynamic-registry", domains: ["transit"], dataSources: [] },
              providers: new Map([["transit", dynCtx.registered.transit]]),
            },
          ]
        : []) as unknown as typeof transitCtx.getIntegrationsByDomain;

    const orchestrator = createTransitOrchestrator(transitCtx);

    // Caller abort rejects immediately without waiting for timeout.
    const caller = new AbortController();
    const abortedSearch = orchestrator.searchByName("Wien", 5, {
      signal: caller.signal,
      deadlineAt: Date.now() + 5_000,
    });
    caller.abort(new Error("caller disconnected"));
    await expect(abortedSearch).rejects.toThrow("caller disconnected");

    // Bounded wait fails open cleanly when upstream is blackholed.
    const t0 = performance.now();
    await expect(waitForDynamicRegistryHydration({ timeoutMs: 25 })).resolves.toBeUndefined();
    expect(performance.now() - t0).toBeLessThan(500);

    for (const fn of shutdowns) await fn();
  });
});
