import { mobilityHttpTransport } from "@openmapx/core/mobility-http-transport";
import { setNominatimServices } from "@openmapx/integration-framework";
import {
  createMockIntegrationContext,
  fakeHttpClient,
  httpStatus,
  installHostCapabilities,
} from "@openmapx/integration-framework/testing";
import { afterEach, expect, it, vi } from "vitest";
import { createBuiltInSharingRuntime } from "../shared-mobility-runtime.js";

afterEach(() => {
  setNominatimServices(null);
  vi.restoreAllMocks();
});

it("uses the host endpoints, exact contributor receipts and per-category decision metrics", async () => {
  const http = fakeHttpClient({
    "https://motis.test/api/v1/rentals": httpStatus(503),
    "https://hosted.test/api/v1/rentals": JSON.stringify({
      providers: [],
      providerGroups: [],
      stations: [],
      vehicles: [],
      zones: [],
    }),
  });
  const ctx = createMockIntegrationContext({
    id: "bike-sharing",
    http,
    requiredServices: { motis: "https://motis.test", nominatim: "https://nominatim.test" },
    manifest: {
      id: "bike-sharing",
      domains: ["data-source"],
      endpointConfigKeys: { transitous: "hosted" },
      dataSources: [
        {
          sourceId: "gbfs",
          name: "GBFS",
          attribution: "Required notice",
          url: "https://feed.test",
          providerCountry: "DE",
          providerPrivacyUrl: "https://feed.test/privacy",
          licensing: {
            version: 1,
            bindings: [
              { scope: "data", subject: "Data", license: { kind: "spdx", expression: "CC0-1.0" } },
            ],
          },
        },
      ],
    },
    config: { hosted: "https://hosted.test" },
  });
  const recordProviderCall = vi.fn();
  installHostCapabilities(ctx, { metricsRecorder: { recordProviderCall } });
  const unsubscribe = vi.fn();
  ctx.cache.onInvalidate = (listener) => {
    listener({ available: true });
    return unsubscribe;
  };
  const shutdown: Array<() => Promise<void>> = [];
  ctx.onShutdown = (handler) => {
    shutdown.push(handler);
  };
  const geocode = vi
    .spyOn(mobilityHttpTransport, "fetchJson")
    .mockResolvedValue({ address: { city: "Berlin" } });

  const { runtime, resolveContributors } = createBuiltInSharingRuntime(ctx);
  const result = await runtime.orchestrate(
    { west: 13, south: 52, east: 14, north: 53 },
    {
      category: "bike",
      motisFormFactors: ["bicycle"],
      adapters: [
        {
          id: "direct",
          fetch: async () => ({
            stations: [],
            vehicles: [
              {
                id: "one",
                coordinates: [13.5, 52.5],
                formFactor: "bicycle",
                isReserved: false,
                isDisabled: false,
                sources: ["gbfs"],
              },
            ],
          }),
        },
      ],
    },
  );
  expect(result.vehicles[0]?.contributors).toMatchObject([
    { sourceId: "gbfs", attributionText: "Required notice" },
  ]);
  expect(resolveContributors(["other"])).toEqual([]);
  expect(result.snapshot?.origin).toBe("transitous");
  expect(http.calls.map((call) => call.url)).toEqual([
    "https://motis.test/api/v1/rentals",
    "https://hosted.test/api/v1/rentals",
  ]);
  expect(new Headers(http.calls[1]?.options?.headers).get("User-Agent")).toMatch(
    /^Open-MapX\/[^ ]+ \(transit@.+\)$/,
  );
  expect(recordProviderCall).toHaveBeenCalledWith(
    { providerId: "shared-mobility-bike", method: "source-policy", outcome: "ok" },
    0,
  );

  expect(await runtime.reverseGeocodeCity(52.5, 13.5)).toBe("Berlin");
  expect(geocode).toHaveBeenCalledWith(
    expect.stringMatching(/^https:\/\/nominatim\.test\/reverse\?/),
    expect.any(Object),
  );
  expect(unsubscribe).not.toHaveBeenCalled();
  await Promise.all(shutdown.map((handler) => handler()));
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it("moves an existing GBFS client to geors and bypasses the old rounded city cache", async () => {
  const geocode = vi
    .spyOn(mobilityHttpTransport, "fetchJson")
    .mockResolvedValue({ address: { city: "Before" } });
  const http = fakeHttpClient(({ url }) =>
    new URL(url).searchParams.get("lat") === "52.50001"
      ? { address: { city: "Local" } }
      : httpStatus(503),
  );
  const ctx = createMockIntegrationContext({ id: "bike-sharing", http });
  const { runtime } = createBuiltInSharingRuntime(ctx);
  expect(await runtime.reverseGeocodeCity(52.5, 13)).toBe("Before");
  setNominatimServices({ geors: "enabled", nominatim: null });
  expect(await runtime.reverseGeocodeCity(52.50001, 13)).toBe("Local");
  expect(await runtime.reverseGeocodeCity(52.50002, 13)).toBeNull();
  setNominatimServices({ geors: "blocked", nominatim: null });
  expect(await runtime.reverseGeocodeCity(52.5, 13)).toBeNull();
  expect(http.calls).toHaveLength(2);
  expect(http.calls[0]).toMatchObject({
    url: expect.stringMatching(/^http:\/\/openmapx-geors:2322\/reverse/),
    options: { redirect: "error" },
  });
  expect(geocode).toHaveBeenCalledOnce();
  runtime.dispose();
});
