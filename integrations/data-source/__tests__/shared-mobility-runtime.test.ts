import { mobilityHttpTransport } from "@openmapx/core/mobility-http-transport";
import {
  createMockIntegrationContext,
  fakeHttpClient,
  httpStatus,
  installHostCapabilities,
} from "@openmapx/integration-framework/testing";
import { afterEach, expect, it, vi } from "vitest";
import { createBuiltInSharingRuntime } from "../shared-mobility-runtime.js";

afterEach(() => {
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
