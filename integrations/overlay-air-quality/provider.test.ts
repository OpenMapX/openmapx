import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { airQualitySourceRefSchema } from "@openmapx/air-quality/api";
import type { IntegrationContext, ProviderCallContext } from "@openmapx/integration-framework";
import { createMockIntegrationContext, nth } from "@openmapx/integration-framework/testing";
import { describe, expect, it, vi } from "vitest";
import { OPENAQ_METADATA_TTL, OPENAQ_SERIES_TTL } from "./cache-policy.js";
import { type OpenAQClient, OpenAQClientError } from "./openaq-client.js";
import { buildOpenAQEvidence, createOpenAQProvider } from "./provider.js";
import {
  type OpenAQHour,
  type OpenAQLicense,
  type OpenAQLocation,
  openAQLocationSchema,
} from "./schemas.js";
import { MemoryUpstreamRuntime } from "./test-helpers.js";

const fixtureDir = fileURLToPath(new URL("./__fixtures__/", import.meta.url));
const fixture = <T>(name: string): T => JSON.parse(readFileSync(`${fixtureDir}${name}`, "utf8"));
const location = nth(fixture<{ results: OpenAQLocation[] }>("locations-page-1.json").results, 0);
const hours = fixture<{ results: OpenAQHour[] }>("sensor-hours.json").results;
const ccBy = nth(fixture<{ results: OpenAQLicense[] }>("license.json").results, 0);
const us = {
  ...ccBy,
  id: 33,
  name: "US Public Domain",
  sourceUrl: "https://example.test/public-domain",
  attributionRequired: false,
};
const catalog = new Map([
  [33, us],
  [41, ccBy],
]);
const granted = { catalog };
const publicBinding = {
  scope: "data",
  license: { kind: "unknown", raw: "US Public Domain", url: us.sourceUrl },
};
const serviceBinding = {
  scope: "service",
  license: { url: "https://docs.openaq.org/about/terms" },
  attribution: {
    placement: "visible",
    compactText: expect.stringContaining('href="https://openaq.org/"'),
  },
};
const call: ProviderCallContext = {
  signal: new AbortController().signal,
  deadlineAt: Date.now() + 3_000,
};

describe("OpenAQ provider normalization", () => {
  it("keeps every series at one location and preserves sensor/source/license provenance", () => {
    const evidence = buildOpenAQEvidence(location, [{ sensor: nth(location.sensors, 1), hours }], {
      catalog,
      requestedPoint: [35.13, -106.58],
    });
    expect(evidence).not.toBeNull();
    expect(new Set(evidence?.series.map((series) => series.coherenceKey)).size).toBe(1);
    expect(evidence?.series[0]).toMatchObject({
      pollutant: "pm25",
      sensorId: "3920",
      cadenceMinutes: 60,
      originalUnit: "µg/m³",
    });
    expect(evidence?.originRecords).toEqual(
      expect.arrayContaining([{ sourceId: "openaq", recordId: expect.stringContaining("3920") }]),
    );
    expect(evidence?.spatial).toMatchObject({
      id: "openaq-location-2178",
      stationClass: "reference",
      mobile: false,
    });
    expect(evidence?.sources[0]).toMatchObject({
      sourceId: "openaq",
      owner: null,
      attribution: "AirNow",
      licensing: { bindings: [serviceBinding, publicBinding] },
    });
    expect(evidence?.qualityStatus).toBe("preliminary");
  });

  it("credits the named provider from captured metadata without inventing a station owner", () => {
    const captured = nth(fixture<{ results: OpenAQLocation[] }>("location-detail.json").results, 0);
    const original = structuredClone(captured);
    const evidence = buildOpenAQEvidence(
      captured,
      [{ sensor: nth(captured.sensors, 0), hours }],
      granted,
    );
    expect(evidence?.sources[0]).toMatchObject({
      name: "OpenAQ via AirNow",
      owner: null,
      attribution: "AirNow",
      licensing: { bindings: [serviceBinding, publicBinding] },
    });
    expect(captured).toEqual(original);
    expect(captured.owner?.name).toBe("Unknown Governmental Organization");
    expect(captured.licenses?.[0]?.attribution.name).toBe("Unknown Governmental Organization");
  });

  it("retains a distinct real owner, provider, supplied notice and attribution link", () => {
    const named = structuredClone(location);
    named.owner = { id: 101, name: "Station operator" };
    named.provider = { id: 102, name: "Data network" };
    named.licenses = [
      {
        id: 41,
        name: "CC BY 4.0",
        attribution: {
          name: "Copyright Measurement contributors",
          url: "https://example.test/credit",
        },
        dateFrom: "2025-01-01",
        dateTo: null,
      },
    ];
    const evidence = buildOpenAQEvidence(named, [{ sensor: nth(named.sensors, 1), hours }], {
      catalog,
    });
    expect(evidence?.sources[0]).toMatchObject({
      name: "OpenAQ via Data network",
      owner: "Station operator",
      attribution: "Copyright Measurement contributors",
      url: "https://example.test/credit",
      licensing: {
        bindings: [
          serviceBinding,
          {
            scope: "data",
            license: { kind: "spdx", expression: "CC-BY-4.0", url: ccBy.sourceUrl },
          },
        ],
      },
    });
  });

  it("prefers a known owner when the licence credit is the verified placeholder", () => {
    const named = structuredClone(location);
    named.owner = { id: 44, name: "Station operator" };
    expect(
      buildOpenAQEvidence(named, [{ sensor: nth(named.sensors, 1), hours }], granted)?.sources[0],
    ).toMatchObject({
      owner: "Station operator",
      attribution: "Station operator",
      name: "OpenAQ via AirNow",
    });
  });

  it("uses OpenAQ when no actual contributor is known without filtering names by a broad unknown pattern", () => {
    const unnamed = structuredClone(location);
    unnamed.provider.name = "Unknown Governmental Organization";
    expect(
      buildOpenAQEvidence(unnamed, [{ sensor: nth(unnamed.sensors, 1), hours }], granted)
        ?.sources[0],
    ).toMatchObject({ owner: null, attribution: "OpenAQ", name: "OpenAQ" });
    unnamed.owner = { id: 44, name: "Unknown Air Research Association" };
    expect(
      buildOpenAQEvidence(unnamed, [{ sensor: nth(unnamed.sensors, 1), hours }], granted)
        ?.sources[0],
    ).toMatchObject({
      owner: "Unknown Air Research Association",
      attribution: "Unknown Air Research Association",
    });
  });

  it("normalizes already persisted raw station metadata without waiting for upstream refresh", async () => {
    const runtime = new MemoryUpstreamRuntime();
    const prefix = "openaq:openaq-v3-openapi-3.0.0:openmapx-openaq-series-v2:";
    await runtime.write(
      `${prefix}locations:bbox:-107.0000,35.0000,-106.0000,36.0000:pm25`,
      {
        items: [location],
        pages: 1,
        truncated: false,
      },
      OPENAQ_METADATA_TTL,
    );
    await runtime.write(
      `${prefix}licenses`,
      { items: [us], pages: 1, truncated: false },
      OPENAQ_METADATA_TTL,
    );
    await runtime.write(
      `${prefix}latest:2178`,
      {
        items: fixture<{ results: unknown[] }>("latest.json").results,
        pages: 1,
        truncated: false,
      },
      OPENAQ_SERIES_TTL,
    );
    const provider = createOpenAQProvider(
      { ...createMockIntegrationContext(), upstreamRuntime: runtime },
      {} as OpenAQClient,
    );
    const page = await provider.getStations?.(
      { south: 35, west: -107, north: 36, east: -106, zoom: 8, pollutant: "pm25", limit: 20 },
      call,
    );
    expect(page?.evidence).toHaveLength(1);
    expect(page?.evidence[0]?.sources[0]).toMatchObject({ owner: null, attribution: "AirNow" });
  });

  it("keeps low-cost and mobile metadata raw-only instead of upgrading it", () => {
    const lowCost = nth(fixture<{ results: OpenAQLocation[] }>("locations-page-1.json").results, 1);
    const mobile = nth(fixture<{ results: OpenAQLocation[] }>("locations-page-2.json").results, 0);
    expect(
      buildOpenAQEvidence(lowCost, [{ sensor: nth(lowCost.sensors, 0), hours }], granted)?.spatial
        .stationClass,
    ).toBe("low-cost");
    expect(
      buildOpenAQEvidence(
        { ...mobile, licenses: location.licenses },
        [{ sensor: nth(mobile.sensors, 0), hours }],
        granted,
      )?.spatial,
    ).toMatchObject({ mobile: true, stationClass: "unknown" });
  });

  it("rejects unsupported units instead of relabeling their concentration", () => {
    const unsupported = structuredClone(location);
    nth(unsupported.sensors, 0).parameter.units = "particles/cm³";
    const altered = hours.map((hour) => ({
      ...hour,
      parameter: { ...hour.parameter, name: "pm10", units: "particles/cm³" },
    }));
    expect(
      buildOpenAQEvidence(
        unsupported,
        [{ sensor: nth(unsupported.sensors, 0), hours: altered }],
        granted,
      ),
    ).toBeNull();
  });

  it("passes request cancellation through discovery, latest, and hourly calls", async () => {
    const seen: AbortSignal[] = [];
    const windows: { from: string; to: string; maxSamples: number }[] = [];
    const client = {
      listLocations: vi.fn(async (_query, signal) => {
        seen.push(signal);
        return { items: [location], truncated: false, pages: 1 };
      }),
      getLatest: vi.fn(async (_id, signal) => {
        seen.push(signal);
        return {
          items: [
            {
              sensorsId: 3920,
              locationsId: 2178,
              value: 9.75,
              datetime: { utc: "2026-08-30T11:00:00Z", local: "2026-08-30T05:00:00-06:00" },
              coordinates: location.coordinates,
            },
          ],
          truncated: false,
          pages: 1,
        };
      }),
      listLicenses: vi.fn(async (signal) => {
        seen.push(signal);
        return { items: [us], truncated: false, pages: 1 };
      }),
      getSensorHours: vi.fn(async (_id, window, signal) => {
        seen.push(signal);
        windows.push(window);
        return { items: hours, truncated: false, pages: 1 };
      }),
    } as unknown as OpenAQClient;
    const provider = createOpenAQProvider(
      createMockIntegrationContext({ id: "overlay-air-quality" }) as IntegrationContext,
      client,
    );
    const result = await provider.getCurrent?.(
      {
        latitude: 35.13,
        longitude: -106.58,
        evaluatedAt: "2026-08-30T12:34:56Z",
        countryCode: "US",
      },
      call,
    );
    expect(result).toHaveLength(1);
    expect(seen).toEqual([call.signal, call.signal, call.signal, call.signal]);
    expect(windows).toEqual([
      {
        from: "2026-08-28T12:00:00.000Z",
        to: "2026-08-30T12:00:00.000Z",
        maxSamples: 48,
      },
    ]);
  });

  it("does not spend a license-catalog request when discovery returns no locations", async () => {
    const client = {
      listLocations: vi.fn(async () => ({ items: [], truncated: false, pages: 1 })),
      listLicenses: vi.fn(),
    } as unknown as OpenAQClient;
    const provider = createOpenAQProvider(createMockIntegrationContext(), client);
    const result = await provider.getCurrent?.(
      {
        latitude: 35.13,
        longitude: -106.58,
        evaluatedAt: "2026-08-30T12:00:00Z",
        countryCode: "US",
      },
      call,
    );
    expect(result).toEqual([]);
    expect(client.listLicenses).not.toHaveBeenCalled();
  });

  it("isolates a failed location when another location can still provide evidence", async () => {
    const sibling = structuredClone(location);
    sibling.id = 3001;
    const client = {
      listLocations: vi.fn(async () => ({
        items: [location, sibling],
        truncated: false,
        pages: 1,
      })),
      listLicenses: vi.fn(async () => ({ items: [us], truncated: false, pages: 1 })),
      getLatest: vi.fn(async (id: number) => {
        if (id === location.id) throw new Error("first station unavailable");
        return {
          items: [
            {
              sensorsId: 3920,
              locationsId: sibling.id,
              value: 9.75,
              datetime: { utc: "2026-08-30T11:00:00Z", local: "2026-08-30T05:00:00-06:00" },
              coordinates: sibling.coordinates,
            },
          ],
          truncated: false,
          pages: 1,
        };
      }),
      getSensorHours: vi.fn(async () => ({ items: hours, truncated: false, pages: 1 })),
    } as unknown as OpenAQClient;
    const provider = createOpenAQProvider(createMockIntegrationContext(), client);
    const result = await provider.getCurrent?.(
      {
        latitude: 35.13,
        longitude: -106.58,
        evaluatedAt: "2026-08-30T12:00:00Z",
        countryCode: "US",
      },
      call,
    );
    expect(result).toHaveLength(1);
    expect(result?.[0]?.spatial.id).toBe("openaq-location-3001");
  });

  it("completes higher-ranked station acquisition before lower-ranked stations spend quota", async () => {
    const first = structuredClone(location);
    first.id = 4000;
    first.distance = 200;
    const second = structuredClone(location);
    second.id = 4001;
    second.distance = 600;

    // Only 2 requests remain after discovery + license catalog: station 1 must finish
    // both getLatest and getSensorHours before station 2 can consume quota.
    let remainingQuota = 2;
    const consumeQuota = (label: string) => {
      if (remainingQuota <= 0) {
        throw new OpenAQClientError("quota_exhausted", `quota exhausted at ${label}`);
      }
      remainingQuota -= 1;
    };

    const callOrder: string[] = [];
    const client = {
      listLocations: vi.fn(async () => ({ items: [first, second], truncated: false, pages: 1 })),
      listLicenses: vi.fn(async () => ({ items: [us], truncated: false, pages: 1 })),
      getLatest: vi.fn(async (id: number) => {
        callOrder.push(`latest:${id}`);
        consumeQuota(`latest:${id}`);
        await new Promise((resolve) => setTimeout(resolve, id === 4000 ? 30 : 5));
        return {
          items: [
            {
              sensorsId: 3920,
              locationsId: id,
              value: 9.75,
              datetime: { utc: "2026-08-30T11:00:00Z", local: "2026-08-30T05:00:00-06:00" },
              coordinates: location.coordinates,
            },
          ],
          truncated: false,
          pages: 1,
        };
      }),
      getSensorHours: vi.fn(async (sensorId: number) => {
        callOrder.push(`hours:${sensorId}`);
        consumeQuota(`hours:${sensorId}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { items: hours, truncated: false, pages: 1 };
      }),
    } as unknown as OpenAQClient;
    const provider = createOpenAQProvider(createMockIntegrationContext(), client);
    const result = await provider.getCurrent?.(
      {
        latitude: 35.13,
        longitude: -106.58,
        evaluatedAt: "2026-08-30T12:00:00Z",
        countryCode: "US",
      },
      call,
    );
    expect(callOrder).toEqual(["latest:4000", "hours:3920", "latest:4001"]);
    expect(result?.map((item) => item.spatial.id)).toEqual(["openaq-location-4000"]);
  });

  it("rethrows unexpected evidence processing errors instead of swallowing them when another station succeeds", async () => {
    const broken = structuredClone(location);
    broken.id = 4100;
    broken.distance = 200;
    Object.defineProperty(broken, "owner", {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error("unexpected evidence processing bug");
      },
    });
    const healthy = structuredClone(location);
    healthy.id = 4101;
    healthy.distance = 600;

    const client = {
      listLocations: vi.fn(async () => ({ items: [broken, healthy], truncated: false, pages: 1 })),
      listLicenses: vi.fn(async () => ({ items: [us], truncated: false, pages: 1 })),
      getLatest: vi.fn(async (id: number) => ({
        items: [
          {
            sensorsId: 3920,
            locationsId: id,
            value: 9.75,
            datetime: { utc: "2026-08-30T11:00:00Z", local: "2026-08-30T05:00:00-06:00" },
            coordinates: location.coordinates,
          },
        ],
        truncated: false,
        pages: 1,
      })),
      getSensorHours: vi.fn(async () => ({ items: hours, truncated: false, pages: 1 })),
    } as unknown as OpenAQClient;
    const provider = createOpenAQProvider(createMockIntegrationContext(), client);
    await expect(
      provider.getCurrent?.(
        {
          latitude: 35.13,
          longitude: -106.58,
          evaluatedAt: "2026-08-30T12:00:00Z",
          countryCode: "US",
        },
        call,
      ),
    ).rejects.toThrow("unexpected evidence processing bug");
  });

  it("preserves deterministic failure and quota error priority across ranked locations", async () => {
    const first = structuredClone(location);
    first.id = 5001;
    first.distance = 200;
    const second = structuredClone(location);
    second.id = 5002;
    second.distance = 600;
    const third = structuredClone(location);
    third.id = 5003;
    third.distance = 1000;

    // Even when station 3 rejects fastest with a non-quota error and station 1 rejects slowest
    // with a quota error, station 2's non-quota error precedes station 3's in ranked order.
    const client = {
      listLocations: vi.fn(async () => ({
        items: [first, second, third],
        truncated: false,
        pages: 1,
      })),
      listLicenses: vi.fn(async () => ({ items: [us], truncated: false, pages: 1 })),
      getLatest: vi.fn(async (id: number) => {
        if (id === 5001) {
          await new Promise((resolve) => setTimeout(resolve, 35));
          throw new OpenAQClientError("quota_exhausted", "quota station 1");
        }
        if (id === 5002) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          throw new Error("station 2 failed");
        }
        throw new Error("station 3 failed");
      }),
      getSensorHours: vi.fn(),
    } as unknown as OpenAQClient;
    const provider = createOpenAQProvider(createMockIntegrationContext(), client);
    await expect(
      provider.getCurrent?.(
        {
          latitude: 35.13,
          longitude: -106.58,
          evaluatedAt: "2026-08-30T12:00:00Z",
          countryCode: "US",
        },
        call,
      ),
    ).rejects.toThrow("station 2 failed");

    // When all stations fail with quota errors, the earliest ranked station's error wins.
    const quotaOnlyClient = {
      listLocations: vi.fn(async () => ({ items: [first, second], truncated: false, pages: 1 })),
      listLicenses: vi.fn(async () => ({ items: [us], truncated: false, pages: 1 })),
      getLatest: vi.fn(async (id: number) => {
        if (id === 5001) {
          await new Promise((resolve) => setTimeout(resolve, 25));
          throw new OpenAQClientError("quota_exhausted", "quota station 1");
        }
        throw new OpenAQClientError("quota_exhausted", "quota station 2");
      }),
      getSensorHours: vi.fn(),
    } as unknown as OpenAQClient;
    const quotaProvider = createOpenAQProvider(createMockIntegrationContext(), quotaOnlyClient);
    await expect(
      quotaProvider.getCurrent?.(
        {
          latitude: 35.13,
          longitude: -106.58,
          evaluatedAt: "2026-08-30T12:00:00Z",
          countryCode: "US",
        },
        call,
      ),
    ).rejects.toThrow("quota station 1");
  });

  it("returns explicit station demand and quota diagnostics", async () => {
    const client = {
      listLocations: vi.fn(async () => ({ items: [location], truncated: false, pages: 1 })),
      listLicenses: vi.fn(async () => ({ items: [us], truncated: false, pages: 1 })),
      getLatest: vi.fn(async () => ({
        items: [
          {
            sensorsId: 3920,
            locationsId: 2178,
            value: 9.75,
            datetime: { utc: "2026-08-30T11:00:00Z", local: "2026-08-30T05:00:00-06:00" },
            coordinates: location.coordinates,
          },
        ],
        truncated: false,
        pages: 1,
      })),
    } as unknown as OpenAQClient;
    const provider = createOpenAQProvider(createMockIntegrationContext(), client);
    const page = await provider.getStations?.(
      { south: 35, west: -107, north: 36, east: -106, zoom: 8, pollutant: "pm25", limit: 20 },
      call,
    );
    expect(page?.diagnostics).toEqual({
      candidateCount: 1,
      servedCount: 1,
      skippedCount: 0,
      quotaDeniedCount: 0,
      failureCount: 0,
    });
  });

  it("declares and implements the precise framework capabilities", () => {
    const provider = createOpenAQProvider(createMockIntegrationContext(), {} as OpenAQClient);
    expect(provider.capabilities).toEqual(new Set(["current", "stations", "pollutants"]));
    expect(provider.sourceIds).toEqual(["openaq"]);
    expect(provider.getForecast).toBeUndefined();
  });
});

describe("OpenAQ interval permissions", () => {
  const early = {
    id: 33,
    name: "US Public Domain",
    attribution: { name: "Original owner", url: "https://example.test/early" },
    dateFrom: "2026-08-29",
    dateTo: "2026-08-29",
  };
  const later = {
    id: 41,
    name: "CC BY 4.0",
    attribution: { name: "Network", url: "https://example.test/later" },
    dateFrom: "2026-08-30",
    dateTo: null,
  };
  const sensor = nth(location.sensors, 1);
  function hour(from: string, to: string) {
    return {
      ...nth(hours, 0),
      period: {
        interval: "01:00:00",
        label: "hour",
        datetimeFrom: { utc: from, local: from },
        datetimeTo: { utc: to, local: to },
      },
    };
  }
  const midnight = hour("2026-08-29T23:00:00Z", "2026-08-30T00:00:00Z");
  const next = hour("2026-08-30T00:00:00Z", "2026-08-30T01:00:00Z");
  const sampled = (
    licenses: OpenAQLocation["licenses"],
    input: OpenAQHour[],
    permissions = catalog,
  ) =>
    buildOpenAQEvidence({ ...location, licenses }, [{ sensor, hours: input }], {
      catalog: permissions,
    });
  it("excludes the midnight endpoint for a half-open hour, and carries every grant for a multi-day result", () => {
    const one = sampled([early, later], [midnight]);
    expect(one?.sources).toMatchObject([
      {
        attribution: "Original owner",
        url: early.attribution.url,
        licensing: { bindings: [serviceBinding, publicBinding] },
      },
    ]);
    const both = sampled([later, early], [midnight, next]);
    expect(both?.sources).toHaveLength(1);
    const source = airQualitySourceRefSchema.parse(both?.sources[0]);
    expect(source.licensing?.bindings).toMatchObject([
      serviceBinding,
      {
        subject: expect.stringContaining("2026-08-29"),
        license: { url: us.sourceUrl },
        notice: "Original owner",
      },
      {
        subject: expect.stringContaining("2026-08-30"),
        license: { url: ccBy.sourceUrl },
        notice: "Network",
      },
    ]);
    expect(JSON.stringify(source)).toContain(later.attribution.url);
    expect(JSON.stringify(source)).toContain(early.attribution.url);
    expect(both?.series[0]?.samples).toHaveLength(2);
  });
  it("does not grant an expired, missing, ambiguous or partly uncovered interval", () => {
    expect(sampled([early], [next])).toBeNull();
    expect(sampled([early], [midnight], new Map())).toBeNull();
    expect(sampled(null, [next])).toBeNull();
    expect(sampled([early, { ...later, dateFrom: "2026-08-29" }], [midnight])).toBeNull();
    expect(sampled([early], [hour("2026-08-29T23:30:00Z", "2026-08-30T00:30:00Z")])).toBeNull();
  });
  it.each(["modificationAllowed", "commercialUseAllowed", "redistributionAllowed"] as const)(
    "removes ineligible samples before combination when %s is false",
    (flag) => {
      const denied = new Map(catalog);
      denied.set(41, { ...ccBy, [flag]: false });
      const result = sampled([early, later], [midnight, next], denied);
      expect(result?.series[0]?.samples).toMatchObject([{ endAt: "2026-08-30T00:00:00Z" }]);
      expect(result?.observedAt).toBe("2026-08-30T00:00:00Z");
      expect(sampled([early, later], [next], denied)).toBeNull();
    },
  );
  it("requires both plausible dates when the UTC field contains a nonzero offset", () => {
    const ambiguous = hour("2026-08-30T00:00:00+02:00", "2026-08-30T01:00:00+02:00");
    expect(sampled([early], [ambiguous])).toBeNull();
    expect(sampled([early, later], [ambiguous])?.sources[0]?.licensing?.bindings).toHaveLength(3);
  });
  it.each([
    { utc: "2026-08-30T00:00:00Z", licenses: [early, later], credit: "Network" },
    { utc: "2026-08-30T00:00:00+02:00", licenses: [early], credit: undefined },
    {
      utc: "2026-08-30T00:00:00+02:00",
      licenses: [early, later],
      credit: "Original owner | Network",
    },
  ])(
    "matches the latest measurement at $utc against every plausible date ($credit)",
    async ({ utc, licenses, credit }) => {
      const client = {
        listLocations: async () => ({ items: [{ ...location, licenses }] }),
        listLicenses: async () => ({ items: [ccBy, us] }),
        getLatest: async () => ({
          items: [
            {
              sensorsId: sensor.id,
              locationsId: location.id,
              value: 5,
              datetime: { utc },
            },
          ],
        }),
      };
      const provider = createOpenAQProvider(
        createMockIntegrationContext(),
        client as unknown as OpenAQClient,
      );
      const response = await provider.getStations?.(
        { south: 35, west: -107, north: 36, east: -106, zoom: 8, pollutant: "pm25", limit: 20 },
        call,
      );
      expect(response?.evidence[0]?.sources[0]?.attribution).toBe(credit);
    },
  );
  it("does not fetch unlicensed measurements during a catalogue failure", async () => {
    const client = {
      listLocations: async () => ({ items: [location] }),
      listLicenses: async () => {
        throw new Error("offline");
      },
      getLatest: vi.fn(),
    };
    const provider = createOpenAQProvider(
      createMockIntegrationContext(),
      client as unknown as OpenAQClient,
    );
    await expect(
      provider.getCurrent?.(
        { latitude: 35.13, longitude: -106.58, evaluatedAt: "2026-08-30T12:00:00Z" },
        call,
      ),
    ).rejects.toThrow("offline");
    expect(client.getLatest).not.toHaveBeenCalled();
  });
  it("retains a missing owner as null and discards unsafe credit URLs", () => {
    const missing = openAQLocationSchema.parse({
      ...location,
      owner: null,
      licenses: [{ ...later, attribution: { name: "Network", url: "javascript:alert(1)" } }],
    });
    expect(
      buildOpenAQEvidence(missing, [{ sensor, hours: [next] }], granted)?.sources,
    ).toMatchObject([
      { owner: null, name: "OpenAQ via AirNow", url: null, attribution: "Network" },
    ]);
  });
});
