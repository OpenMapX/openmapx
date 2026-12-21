import type { CacheClient, HostIntegrationContext } from "@openmapx/integration-framework";
import {
  createFencedMemoryCache,
  createMockIntegrationContext,
  installHostCapabilities,
  nth,
  routeRequest,
} from "@openmapx/integration-framework/testing";
import { describe, expect, it, vi } from "vitest";
import { setup as geocoding } from "../../geocoding/index.js";
import { setup as poiSearch } from "../../poi-search/index.js";
import { setup } from "../index.js";

function reply() {
  const send = vi.fn();
  return {
    send,
    status: vi.fn(() => ({ send })),
    header: vi.fn(),
    type: vi.fn(),
  };
}

describe("search suggestions route", () => {
  it("returns an empty response for a one-character query", async () => {
    const ctx = createMockIntegrationContext();
    setup(ctx);
    const res = reply();
    await nth(ctx.registered.routes, 0).handler(routeRequest({ query: { q: "F" } }), res);
    expect(res.send).toHaveBeenCalledWith({
      suggestions: [],
      attributions: [],
      partial: false,
    });
  });

  it.each([
    [" ﬀ ", ["specialist"]],
    [" A- ", ["geocoding", "poi-search"]],
  ] as const)("routes %s only to providers whose prefix matches", async (q, expected) => {
    const ctx = createMockIntegrationContext();
    const called: string[] = [];
    const integrations = ["geocoding", "poi-search", "specialist"].map((id) => {
      const searchSuggestions = async () => {
        called.push(id);
        return { suggestions: [], attributions: [], freshnessSeconds: 300 };
      };
      return { id, providers: new Map([["search-suggestions", [{ id, searchSuggestions }]]]) };
    });
    ctx.getIntegrationsByDomain = (domain) =>
      (domain === "search-suggestions" ? integrations : []) as unknown as ReturnType<
        HostIntegrationContext["getIntegrationsByDomain"]
      >;
    setup(ctx);
    await nth(ctx.registered.routes, 0).handler(routeRequest({ query: { q } }), reply());
    expect(called.sort()).toEqual(expected);
  });

  it("invalidates the aggregate when a geocoder version changes", async () => {
    const ctx = createMockIntegrationContext({ cache: createFencedMemoryCache() });
    const manifest = { version: "1.0.0" };
    const searchSuggestions = vi.fn(async () => ({
      suggestions: [],
      attributions: [],
      freshnessSeconds: 300,
    }));
    ctx.getIntegrationsByDomain = (domain) =>
      (domain === "geocoding"
        ? [{ id: "selected", manifest, providers: new Map() }]
        : [
            {
              id: "geocoding",
              providers: new Map([[domain, [{ id: "geocoding", searchSuggestions }]]]),
            },
          ]) as unknown as ReturnType<HostIntegrationContext["getIntegrationsByDomain"]>;
    setup(ctx);
    const search = () =>
      nth(ctx.registered.routes, 0).handler(routeRequest({ query: { q: "Berlin" } }), reply());
    await search();
    await search();
    expect(searchSuggestions).toHaveBeenCalledTimes(1);
    manifest.version = "1.0.1";
    await search();
    expect(searchSuggestions).toHaveBeenCalledTimes(2);
  });

  it("bypasses aggregate storage for a hosted geocoding primary", async () => {
    const ctx = createMockIntegrationContext({
      providerOrder: { geocoding: ["geocoding-maptiler"] },
    });
    const cache = vi.spyOn(ctx.cache, "withCache");
    setup(ctx);
    const res = reply();
    await nth(ctx.registered.routes, 0).handler(routeRequest({ query: { q: "Berlin" } }), res);
    expect(cache).not.toHaveBeenCalled();
    expect(res.header).toHaveBeenCalledWith("Cache-Control", "no-store");
  });
  it("rejects incomplete proximity", async () => {
    const ctx = createMockIntegrationContext();
    setup(ctx);
    const res = reply();
    await nth(ctx.registered.routes, 0).handler(
      routeRequest({ query: { q: "FRA", lat: "50" } }),
      res,
    );
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it("marks degraded aggregate responses as non-cacheable", async () => {
    const degraded = {
      suggestions: [{ id: "available", name: "Available" }],
      attributions: [],
      partial: true,
    };
    const calls: Array<{ key: string; ttlSeconds: number; callerSignal?: AbortSignal }> = [];
    const cacheVerdicts: Array<{ degraded?: boolean; complete?: boolean }> = [];
    const withCache: CacheClient["withCache"] = async <T>(
      key: string,
      ttlSeconds: number,
      _load: (operationSignal: AbortSignal) => Promise<T>,
      callerSignal?: AbortSignal,
      shouldCache?: (value: T) => boolean,
    ) => {
      calls.push({ key, ttlSeconds, callerSignal });
      // The cache answers with a canned aggregate in place of the route's own load,
      // and records how the route's cache predicate judges it and its complete twin.
      const answer = degraded as T;
      cacheVerdicts.push({
        degraded: shouldCache?.(answer),
        complete: shouldCache?.({ ...degraded, partial: false } as T),
      });
      return answer;
    };
    const ctx = createMockIntegrationContext({
      cache: {
        get: async () => null,
        set: async () => undefined,
        del: async () => undefined,
        withCache,
      },
    });
    setup(ctx);
    const res = reply();

    await nth(ctx.registered.routes, 0).handler(routeRequest({ query: { q: "Berlin" } }), res);

    expect(res.header).toHaveBeenCalledWith("Cache-Control", "no-store");
    expect(calls).toEqual([{ key: expect.any(String), ttlSeconds: 300, callerSignal: undefined }]);
    expect(cacheVerdicts).toEqual([{ degraded: false, complete: true }]);
  });
});

it("serves the selected geocoder and both catalogs through the same cached fan-out", async () => {
  const geo = createMockIntegrationContext({
    id: "geocoding",
    providerOrder: { geocoding: ["selected"] },
  });
  const receipt = { sourceId: "fixture", name: "Selected geocoder" };
  const autocomplete = vi.fn(async () => [
    {
      id: "shop",
      label: "Starbucks",
      type: "poi",
      coordinates: [13.4, 52.52],
      contributors: [receipt],
    },
  ]);
  const unlisted = vi.fn();
  geo.getIntegrationsByDomain = () =>
    [
      { id: "unlisted", providers: new Map([["geocoding", [{ autocomplete: unlisted }]]]) },
      { id: "selected", providers: new Map([["geocoding", [{ autocomplete }]]]) },
    ] as unknown as ReturnType<HostIntegrationContext["getIntegrationsByDomain"]>;
  geocoding(geo);
  const poi = createMockIntegrationContext({ id: "poi-search" });
  poiSearch(poi);
  const ctx = createMockIntegrationContext({
    id: "search-suggestions",
    cache: createFencedMemoryCache(),
  });
  const recordProviderCall = vi.fn();
  installHostCapabilities(ctx, { metricsRecorder: { recordProviderCall } });
  ctx.getIntegrationsByDomain = () =>
    [geo, poi].map((owner) => ({
      id: owner.id,
      providers: new Map([["search-suggestions", owner.registered.searchSuggestions]]),
    })) as unknown as ReturnType<HostIntegrationContext["getIntegrationsByDomain"]>;
  setup(ctx);
  async function search(q: string, country = "DE", zoom = "14.8") {
    const res = reply();
    await nth(ctx.registered.routes, 0).handler(
      routeRequest({ query: { q, country, zoom, lat: "52.521", lng: "13.401", limit: "20" } }),
      res,
    );
    return JSON.parse(JSON.stringify(res.send.mock.calls[0]?.[0]));
  }
  const first = await search("Starbucks");
  expect(first).toMatchObject({
    partial: false,
    attributions: expect.arrayContaining([receipt]),
    suggestions: expect.arrayContaining([
      expect.objectContaining({ id: "shop", provider: "selected", contributors: [receipt] }),
      expect.objectContaining({ type: "brand", brand: expect.objectContaining({ qid: "Q37158" }) }),
    ]),
  });
  expect(unlisted).not.toHaveBeenCalled();
  expect(autocomplete).toHaveBeenCalledWith(
    "Starbucks",
    "en",
    { proximity: [13.4, 52.52], zoom: 14 },
    expect.objectContaining({ signal: expect.anything() }),
  );
  expect(await search("Starbucks", "de", "14")).toEqual(first);
  expect(recordProviderCall.mock.calls.map(([r]) => r.providerId).sort()).toEqual([
    "geocoding",
    "poi-search-brands",
    "poi-search-presets",
  ]);
  // An unrecognized geocoder cannot grant independent storage. Only
  // identical requests share the aggregate in this fixture.
  await search("Starbucks", "fr");
  expect(recordProviderCall).toHaveBeenCalledTimes(6);
  expect(autocomplete).toHaveBeenCalledTimes(2);
  await search("Starbucks", "fr", "12");
  expect(autocomplete).toHaveBeenCalledTimes(3);
  expect((await search("gelato")).suggestions).toContainEqual(
    expect.objectContaining({ id: "category-preset:amenity/ice_cream" }),
  );
  ctx.getDisallowedIntegrationIds = async () => new Set(["poi-search"]);
  expect((await search("Starbucks")).suggestions).toEqual([
    expect.objectContaining({ id: "shop" }),
  ]);

  ctx.getDisallowedIntegrationIds = async () => new Set(["selected", "poi-search"]);
  geo.getDisallowedIntegrationIds = ctx.getDisallowedIntegrationIds;
  expect((await search("Starbucks")).suggestions).toEqual([]);
  expect(autocomplete).toHaveBeenCalledTimes(5);
});
