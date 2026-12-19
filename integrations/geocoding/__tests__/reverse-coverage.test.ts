import type { CoveragePolygon } from "@openmapx/core/coverage";
import { setOsmQueryEngineState } from "@openmapx/core/utils/osm-query-state";
import {
  type HostIntegrationContext,
  integrationManifestSchema,
  type ProviderHealthHandle,
  setNominatimServices,
} from "@openmapx/integration-framework";
import {
  createFencedMemoryCache,
  createMockIntegrationContext,
  fakeHttpClient,
  fetchFixtureHttpClient,
  routeRequest,
} from "@openmapx/integration-framework/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setup as maptiler } from "../../geocoding-maptiler/index.js";
import maptilerManifest from "../../geocoding-maptiler/manifest.json";
import { setup as nominatim } from "../../geocoding-nominatim/index.js";
import nominatimManifest from "../../geocoding-nominatim/manifest.json";
import { setup as pelias } from "../../geocoding-pelias/index.js";
import peliasManifest from "../../geocoding-pelias/manifest.json";
import { setup } from "../index.js";
import { getGeocodingProvider } from "../orchestrator.js";

const berlin = [52.52, 13.4] as const;
const tokyo = [35.68, 139.76] as const;
const germany: CoveragePolygon = {
  outer: [
    [
      [5, 47],
      [16, 47],
      [16, 56],
      [5, 56],
      [5, 47],
    ],
  ],
  exclusions: [],
};
function coverage(polygon?: CoveragePolygon) {
  setOsmQueryEngineState({
    engines: [],
    selectionVerified: true,
    allowPublicOverpass: false,
    extractCoverage: polygon ? [polygon] : undefined,
  });
}

afterEach(() => {
  setNominatimServices(null);
  setOsmQueryEngineState(null);
  vi.unstubAllGlobals();
});

const nominatimAdapter = {
  name: "nominatim",
  register: nominatim,
  manifest: nominatimManifest,
  empty: { error: "Unable to geocode" },
};
const adapters = [
  nominatimAdapter,
  { name: "pelias", register: pelias, manifest: peliasManifest, empty: { features: [] } },
];

function harness(adapter: (typeof adapters)[number], managed = true) {
  coverage(germany);
  const local = vi.fn(async () => Response.json(adapter.empty));
  vi.stubGlobal("fetch", local);
  const hosted = fakeHttpClient(() => ({
    features: [
      {
        id: "place.tokyo",
        place_name: "Tokyo, Japan",
        text: "Tokyo",
        place_type: ["place"],
        geometry: { type: "Point", coordinates: [139.76, 35.68] },
        properties: {},
        context: [],
      },
    ],
  }));
  const service = `http://${adapter.name}.test`;
  const integrations = [adapter, { manifest: maptilerManifest, register: maptiler }].map(
    ({ manifest, register }) => {
      const provider = createMockIntegrationContext({
        id: manifest.id,
        manifest: integrationManifestSchema.parse(manifest),
        http:
          manifest.id === maptilerManifest.id
            ? hosted
            : fetchFixtureHttpClient((url, init) => fetch(url, init)),
        requiredServices: managed ? { [adapter.name]: service } : {},
        config: { apiKey: "fixture", endpoint: service },
      });
      register(provider);
      return {
        id: manifest.id,
        manifest: provider.manifest,
        providers: new Map([["geocoding", provider.registered.geocoding]]),
      };
    },
  );
  const order = integrations.map((i) => i.id);
  const cache = createFencedMemoryCache();
  const ctx = createMockIntegrationContext({
    providerOrder: { geocoding: order },
    cache,
  });
  ctx.getIntegrationsByDomain = () =>
    integrations as unknown as ReturnType<HostIntegrationContext["getIntegrationsByDomain"]>;
  const health = {
    isHealthy: vi.fn(async (_id: string) => true),
    recordSuccess: vi.fn(async () => {}),
    recordFailure: vi.fn(async () => {}),
    getSnapshot: vi.fn(),
  } satisfies ProviderHealthHandle;
  Object.assign(ctx, { providerHealth: health });
  setup(ctx);
  const route = ctx.registered.routes.find((r) => r.path === "/geocode/reverse");
  if (!route) throw new Error("Missing reverse route");
  const header = vi.fn();
  const reverse = async (lat: number, lng: number) => {
    const send = vi.fn();
    await route.handler(routeRequest({ query: { lat: String(lat), lng: String(lng) } }), {
      send,
      header,
      status: vi.fn(),
      type: vi.fn(),
    });
    return send.mock.calls[0]?.[0];
  };
  return {
    health,
    local,
    hosted,
    order,
    reverse,
    cache,
    header,
    provider: getGeocodingProvider(ctx),
  };
}

describe.each(adapters)("managed $name", (adapter) => {
  it("skips the German extract in Tokyo and never uses it as a last resort", async () => {
    const { reverse, local, hosted, order, health } = harness(adapter);
    expect(await reverse(...tokyo)).toMatchObject({ provider: "geocoding-maptiler" });
    order.pop();
    expect(await reverse(...tokyo)).toBeNull();
    expect(health.isHealthy.mock.calls).toEqual([["geocoding-maptiler"]]);
    expect(local).not.toHaveBeenCalled();
    expect(hosted.calls).toHaveLength(1);
  });

  it("falls through on a covered timeout, skips the cooling geocoder and accepts its empty recovery", async () => {
    const { provider, local, hosted, health } = harness(adapter);
    local.mockRejectedValueOnce(new DOMException("deadline", "TimeoutError"));
    expect(await provider.reverseGeocode(...berlin)).toMatchObject({
      provider: "geocoding-maptiler",
    });
    expect(health.recordFailure).toHaveBeenCalledWith(
      adapter.manifest.id,
      expect.any(Number),
      "timeout",
      undefined,
      true,
    );
    health.isHealthy.mockImplementation(async (id) => id !== adapter.manifest.id);
    expect(await provider.reverseGeocode(...berlin)).toMatchObject({
      provider: "geocoding-maptiler",
    });
    expect(await provider.geocode("Tokyo")).toMatchObject([{ provider: "geocoding-maptiler" }]);
    expect(await provider.autocomplete("Tokyo")).toMatchObject([
      { provider: "geocoding-maptiler" },
    ]);
    expect(local).toHaveBeenCalledOnce();
    health.isHealthy.mockResolvedValue(true);
    expect(await provider.reverseGeocode(...berlin)).toBeNull();
    expect(local).toHaveBeenCalledTimes(2);
    expect(hosted.calls).toHaveLength(4);
    expect(health.recordSuccess).toHaveBeenLastCalledWith(adapter.manifest.id, expect.any(Number));
  });

  it("caches repeated outside lookups for a day", async () => {
    const { reverse, local, hosted, cache, header, health } = harness(adapter);
    for (let i = 0; i < 2; i++) {
      expect(await reverse(...tokyo)).toMatchObject({ provider: "geocoding-maptiler" });
    }
    expect(local).not.toHaveBeenCalled();
    expect(hosted.calls).toHaveLength(1);
    expect(health.isHealthy).toHaveBeenCalledOnce();
    expect([...cache.ttls.values()]).toEqual([86400]);
    expect(header).toHaveBeenCalledWith("Cache-Control", "public, max-age=86400");
  });

  it("separates points on opposite sides of the extract in the same rounded cell", async () => {
    const { reverse, local, hosted, cache } = harness(adapter);
    // Both longitudes round to 16.0000, the eastern edge of the fixture.
    expect(await reverse(52, 16.00001)).toMatchObject({ provider: "geocoding-maptiler" });
    expect(await reverse(52, 15.99999)).toBeNull();
    expect(local).toHaveBeenCalledOnce();
    expect(hosted.calls).toHaveLength(1);
    expect(cache.values.size).toBe(2);
  });

  it("does not cache a fallback after a classification failure", async () => {
    const { reverse, local, hosted, cache, header } = harness(adapter);
    coverage({
      get outer(): CoveragePolygon["outer"] {
        throw new Error("Unreadable boundary");
      },
      exclusions: [],
    });
    for (let i = 0; i < 2; i++) {
      expect(await reverse(...berlin)).toMatchObject({ provider: "geocoding-maptiler" });
    }
    expect(local).not.toHaveBeenCalled();
    expect(hosted.calls).toHaveLength(2);
    expect(cache.values.size).toBe(0);
    expect(header).toHaveBeenCalledWith("Cache-Control", "no-store");
  });

  it("stops on an empty covered lookup and re-evaluates coverage and order for the same point", async () => {
    const { reverse, local, hosted, order, cache, header } = harness(adapter);
    expect(await reverse(...berlin)).toBeNull();
    expect(cache.values.size).toBe(1);
    expect(header).toHaveBeenCalledWith("Cache-Control", "public, max-age=86400");
    expect(hosted.calls).toHaveLength(0);
    coverage({
      outer: germany.outer,
      exclusions: [
        [
          [13, 52],
          [14, 52],
          [14, 53],
          [13, 53],
          [13, 52],
        ],
      ],
    });
    expect(await reverse(...berlin)).toMatchObject({ provider: "geocoding-maptiler" });
    expect(local).toHaveBeenCalledTimes(1);
    coverage(germany);
    order.reverse();
    expect(await reverse(...berlin)).toMatchObject({ provider: "geocoding-maptiler" });
    expect(hosted.calls).toHaveLength(2);
  });

  it("credits the local geocoder for a covered match", async () => {
    const { reverse, local, hosted } = harness(adapter);
    const match =
      adapter.name === "nominatim"
        ? { address: { city: "Berlin" } }
        : { features: [{ properties: { label: "Berlin", locality: "Berlin" } }] };
    local.mockResolvedValueOnce(Response.json(match));
    expect(await reverse(...berlin)).toMatchObject({
      provider: adapter.manifest.id,
      city: "Berlin",
    });
    expect(hosted.calls).toHaveLength(0);
  });

  it("continues after an upstream failure inside the extract", async () => {
    const { reverse, local } = harness(adapter);
    local.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    expect(await reverse(...berlin)).toMatchObject({ provider: "geocoding-maptiler" });
  });

  it("does not mistake an error in a successful HTTP response for a miss", async () => {
    const { reverse, local } = harness(adapter);
    const error =
      adapter.name === "nominatim"
        ? { error: "Internal error" }
        : { geocoding: { errors: ["Internal error"] }, features: [] };
    local.mockResolvedValueOnce(Response.json(error));
    expect(await reverse(...berlin)).toMatchObject({ provider: "geocoding-maptiler" });
  });

  it("keeps the normal fallback and cache for a configured endpoint", async () => {
    const { reverse, local, hosted } = harness(adapter, false);
    for (let i = 0; i < 2; i++)
      expect(await reverse(...berlin)).toMatchObject({ provider: "geocoding-maptiler" });
    expect(local).toHaveBeenCalledTimes(1);
    expect(hosted.calls).toHaveLength(1);
  });

  it("keeps trying geocoders when the extract is unknown", async () => {
    const { reverse, local } = harness(adapter);
    coverage();
    expect(await reverse(...tokyo)).toMatchObject({ provider: "geocoding-maptiler" });
    expect(local).toHaveBeenCalledOnce();
  });

  it("treats a text search bias as a hint and falls through on empty", async () => {
    const { provider, local } = harness(adapter);
    if (adapter.name === "nominatim") local.mockImplementation(async () => Response.json([]));
    const proximity: [number, number] = [tokyo[1], tokyo[0]];
    expect(await provider.geocode("Tokyo", "en", proximity)).toMatchObject([
      { provider: "geocoding-maptiler" },
    ]);
    expect(await provider.autocomplete("Tokyo", "en", { proximity })).toMatchObject([
      { provider: "geocoding-maptiler" },
    ]);
    expect(local).toHaveBeenCalledTimes(2);
  });
});

it("keeps the hosted-only cache when an unlisted regional geocoder is loaded", async () => {
  const { reverse, local, hosted, order } = harness(nominatimAdapter);
  order.shift();
  expect(await reverse(...berlin)).toMatchObject({ provider: "geocoding-maptiler" });
  expect(await reverse(...berlin)).toMatchObject({ provider: "geocoding-maptiler" });
  expect(hosted.calls).toHaveLength(1);
  expect(local).not.toHaveBeenCalled();
});

it("treats geors coverage as unknown even when the previous managed service covered the point", async () => {
  const { provider, local, hosted } = harness(nominatimAdapter);
  setNominatimServices({ geors: "enabled", nominatim: "http://nominatim.test" });
  for (const [lat, lng] of [berlin, tokyo]) {
    expect(await provider.reverseGeocode(lat, lng)).toMatchObject({
      provider: "geocoding-maptiler",
    });
  }
  expect(local).toHaveBeenCalledTimes(2);
  expect(hosted.calls).toHaveLength(2);
  setNominatimServices({ geors: "off", nominatim: "http://nominatim.test" });
  expect(await provider.reverseGeocode(...berlin)).toBeNull();
  expect(hosted.calls).toHaveLength(2);
});
