import type { CoveragePolygon } from "@openmapx/core/coverage";
import {
  getOsmQueryEngineState,
  setOsmQueryEngineState,
} from "@openmapx/core/utils/osm-query-state";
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

function harness(
  adapter: (typeof adapters)[number],
  managed = true,
  cache = createFencedMemoryCache(),
) {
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
        config: {
          apiKey: "fixture",
          endpoint: service,
          controlledEndpoint: service,
          proxyAgreement: true,
        },
      });
      register(provider);
      return {
        id: manifest.id,
        manifest: provider.manifest,
        isBuiltIn: true,
        config: provider.config,
        resolvedServices: managed ? { [adapter.name]: { enabled: true, url: service } } : {},
        providers: new Map([["geocoding", provider.registered.geocoding]]),
      };
    },
  );
  const order = integrations.map((i) => i.id);
  const ctx = createMockIntegrationContext({
    providerOrder: { geocoding: order },
    cache,
  });
  const excluded = new Set<string>();
  ctx.getDisallowedIntegrationIds = async () => excluded;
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
  const errorSend = vi.fn();
  const reverse = async (lat: number, lng: number) => {
    const send = vi.fn();
    await route.handler(routeRequest({ query: { lat: String(lat), lng: String(lng) } }), {
      send,
      header,
      status: (code) => ({
        send: (value) => {
          errorSend(code, value);
          send(value);
        },
      }),
      type: vi.fn(),
    });
    return send.mock.calls[0]?.[0];
  };
  return {
    health,
    local,
    hosted,
    excluded,
    order,
    reverse,
    errorSend,
    cache,
    header,
    provider: getGeocodingProvider(ctx),
  };
}

describe.each(adapters)("managed $name", (adapter) => {
  const match =
    adapter.name === "nominatim"
      ? { address: { city: "Berlin" } }
      : { features: [{ properties: { label: "Berlin", locality: "Berlin" } }] };

  it("asks the managed index even when a downloaded boundary excludes Tokyo", async () => {
    const { reverse, local, hosted, order, health } = harness(adapter);
    expect(await reverse(...tokyo)).toBeNull();
    order.pop();
    expect(await reverse(...tokyo)).toBeNull();
    expect(health.isHealthy).toHaveBeenCalled();
    expect(local).toHaveBeenCalledTimes(2);
    expect(hosted.calls).toHaveLength(0);
  });

  it("records outages and cooling without expanding the local recipient list", async () => {
    const { provider, local, hosted, health } = harness(adapter);
    local.mockRejectedValueOnce(new DOMException("deadline", "TimeoutError"));
    await expect(provider.reverseGeocode(...berlin)).rejects.toThrow("deadline");
    expect(health.recordFailure).toHaveBeenCalledWith(
      adapter.manifest.id,
      expect.any(Number),
      "timeout",
      undefined,
      true,
    );
    health.isHealthy.mockResolvedValue(false);
    await expect(provider.reverseGeocode(...berlin)).rejects.toThrow("cooling down");
    await expect(provider.geocode("Tokyo")).rejects.toThrow("cooling down");
    await expect(provider.autocomplete("Tokyo")).rejects.toThrow("cooling down");
    expect(local).toHaveBeenCalledOnce();
    health.isHealthy.mockResolvedValue(true);
    expect(await provider.reverseGeocode(...berlin)).toBeNull();
    expect(local).toHaveBeenCalledTimes(2);
    expect(hosted.calls).toHaveLength(0);
    expect(health.recordSuccess).toHaveBeenLastCalledWith(adapter.manifest.id, expect.any(Number));
  });

  it("separates points on opposite sides of the extract in the same rounded cell", async () => {
    const { reverse, local, hosted, cache } = harness(adapter);
    expect(await reverse(52, 16.00001)).toBeNull();
    expect(await reverse(52, 15.99999)).toBeNull();
    expect(local).toHaveBeenCalledTimes(2);
    expect(hosted.calls).toHaveLength(0);
    expect(cache.values.size).toBe(0);
  });

  it("never reads malformed geometry from an unrelated download", async () => {
    const { reverse, local, hosted, cache, header } = harness(adapter);
    coverage({
      get outer(): CoveragePolygon["outer"] {
        throw new Error("Unreadable boundary");
      },
      exclusions: [],
    });
    expect(await reverse(...berlin)).toBeNull();
    expect(local).toHaveBeenCalledOnce();
    expect(hosted.calls).toHaveLength(0);
    expect(cache.values.size).toBe(0);
    expect(header).toHaveBeenCalledWith("Cache-Control", "no-store");
  });

  it("keeps local misses and honors an explicit change of primary", async () => {
    const { reverse, local, hosted, order, cache, header } = harness(adapter);
    expect(await reverse(...berlin)).toBeNull();
    expect(cache.values.size).toBe(0);
    expect(local).toHaveBeenCalledOnce();
    expect(hosted.calls).toHaveLength(0);
    expect(header).toHaveBeenCalledWith("Cache-Control", "no-store");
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
    expect(await reverse(...berlin)).toBeNull();
    expect(local).toHaveBeenCalledTimes(2);
    coverage(germany);
    order.reverse();
    expect(await reverse(...berlin)).toMatchObject({ provider: "geocoding-maptiler" });
    expect(hosted.calls).toHaveLength(1);
  });

  it("reuses a credited local match only at the exact point and under the same permission", async () => {
    const { reverse, local, hosted, cache } = harness(adapter);
    local.mockResolvedValueOnce(Response.json(match));
    const result = await reverse(...berlin);
    expect(result).toMatchObject({
      provider: adapter.manifest.id,
      city: "Berlin",
    });
    expect(await reverse(...berlin)).toEqual(result);
    expect(local).toHaveBeenCalledOnce();
    expect(await reverse(52.52001, 13.4)).toBeNull();
    expect(await reverse(52.52001, 13.4)).toBeNull();
    expect(local).toHaveBeenCalledTimes(3);
    expect(cache.values.size).toBe(1);
    setOsmQueryEngineState({ ...getOsmQueryEngineState(), policyRevision: () => "changed" });
    expect(await reverse(...berlin)).toBeNull();
    expect(local).toHaveBeenCalledTimes(4);
    expect(hosted.calls).toHaveLength(0);
  });

  it("cannot reuse a managed address after the provider is blocked or reloaded", async () => {
    const { reverse, local, excluded, cache } = harness(adapter);
    local.mockResolvedValueOnce(Response.json(match));
    expect(await reverse(...berlin)).toMatchObject({ city: "Berlin" });
    excluded.add(adapter.manifest.id);
    expect(await reverse(...berlin)).toMatchObject({ code: "GEOCODING_UNAVAILABLE" });
    const reloaded = harness(adapter, true, cache);
    expect(await reloaded.reverse(...berlin)).toBeNull();
    expect(reloaded.local).toHaveBeenCalledOnce();
  });

  it("queries the local index directly while the service selection is unverified", async () => {
    const { reverse, local, cache } = harness(adapter);
    local.mockResolvedValueOnce(Response.json(match));
    expect(await reverse(...berlin)).toMatchObject({ city: "Berlin" });
    setOsmQueryEngineState({ ...getOsmQueryEngineState(), selectionVerified: false });
    expect(await reverse(...berlin)).toBeNull();
    local.mockResolvedValueOnce(Response.json(match));
    expect(await reverse(52.521, 13.4)).toMatchObject({ city: "Berlin" });
    expect(cache.values.size).toBe(1);
    expect(local).toHaveBeenCalledTimes(3);
  });

  it("does not store a reverse lookup after permission changes during acquisition", async () => {
    const { reverse, local, cache } = harness(adapter);
    local.mockImplementationOnce(async () => {
      setOsmQueryEngineState({ ...getOsmQueryEngineState(), policyRevision: () => "changed" });
      return Response.json(match);
    });
    expect(await reverse(...berlin)).toMatchObject({ code: "GEOCODING_UNAVAILABLE" });
    expect(cache.values.size).toBe(0);
  });

  it("stops after an upstream failure inside the extract", async () => {
    const { reverse, local, errorSend } = harness(adapter);
    local.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    expect(await reverse(...berlin)).toMatchObject({ code: "GEOCODING_UNAVAILABLE" });
    expect(errorSend).toHaveBeenCalledWith(
      503,
      expect.objectContaining({ code: "GEOCODING_UNAVAILABLE" }),
    );
  });

  it("does not mistake an error in a successful HTTP response for a miss", async () => {
    const { reverse, local } = harness(adapter);
    const error =
      adapter.name === "nominatim"
        ? { error: "Internal error" }
        : { geocoding: { errors: ["Internal error"] }, features: [] };
    local.mockResolvedValueOnce(Response.json(error));
    expect(await reverse(...berlin)).toMatchObject({ code: "GEOCODING_UNAVAILABLE" });
  });

  it.each([true, false])("does not infer an area gap from a miss (managed=%s)", async (managed) => {
    const { reverse, local, hosted } = harness(adapter, managed);
    coverage();
    expect(await reverse(...tokyo)).toBeNull();
    expect(local).toHaveBeenCalledOnce();
    expect(hosted.calls).toHaveLength(0);
  });
  it("keeps a text search bias local on an empty answer", async () => {
    const { provider, local, hosted } = harness(adapter);
    if (adapter.name === "nominatim") local.mockImplementation(async () => Response.json([]));
    const proximity: [number, number] = [tokyo[1], tokyo[0]];
    expect(await provider.geocode("Tokyo", "en", proximity)).toEqual([]);
    expect(await provider.autocomplete("Tokyo", "en", { proximity })).toEqual([]);
    expect(local).toHaveBeenCalledTimes(2);
    expect(hosted.calls).toHaveLength(0);
  });
});

it("keeps a hosted primary out of shared caches", async () => {
  const { reverse, local, hosted, order, cache } = harness(nominatimAdapter);
  order.shift();
  expect(await reverse(...berlin)).toMatchObject({ provider: "geocoding-maptiler" });
  expect(await reverse(...berlin)).toMatchObject({ provider: "geocoding-maptiler" });
  expect(hosted.calls).toHaveLength(2);
  expect(local).not.toHaveBeenCalled();
  expect(cache.values.size).toBe(0);
});

it("treats geors coverage as unknown even when the previous service covered the point", async () => {
  const { provider, local, hosted } = harness(nominatimAdapter);
  setNominatimServices({ geors: "enabled", nominatim: "http://nominatim.test" });
  for (const [lat, lng] of [berlin, tokyo])
    expect(await provider.reverseGeocode(lat, lng)).toBeNull();
  expect(local).toHaveBeenCalledTimes(2);
  setNominatimServices({ geors: "off", nominatim: "http://nominatim.test" });
  expect(await provider.reverseGeocode(...berlin)).toBeNull();
  expect(hosted.calls).toHaveLength(0);
});
