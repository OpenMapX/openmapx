import type { AirQualityProvider, IntegrationContext } from "@openmapx/integration-framework";
import {
  createMockIntegrationContext,
  routeRequest,
} from "@openmapx/integration-framework/testing";
import { licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createOpaqueCursorCodec } from "../../../apps/api/src/services/opaque-cursor.js";
import { MemoryUpstreamRuntime } from "../../overlay-air-quality/test-helpers.js";
import { setup } from "../index.js";
import { webMercatorCell } from "../stations.js";
import { evidence, fakeReply, integration } from "./fixtures.js";

const now = "2026-08-30T12:00:00.000Z";

function context(getStations: AirQualityProvider["getStations"]) {
  const provider: AirQualityProvider = {
    id: "fixture-provider",
    sourceIds: ["fixture-source"],
    priority: 10,
    capabilities: new Set(["stations", "pollutants"]),
    coverage: { bbox: [-180, -90, 180, 90] },
    getStations,
  };
  const ctx = createMockIntegrationContext({ id: "air-quality" });
  Object.assign(ctx, {
    getIntegrationsByDomain: () => [integration(provider)],
    upstreamRuntime: new MemoryUpstreamRuntime(),
    cursorCodec: createOpaqueCursorCodec("a".repeat(32), () => Date.parse(now)),
  });
  return ctx as typeof ctx & IntegrationContext;
}

async function invoke(ctx: ReturnType<typeof context>, query: Record<string, string>) {
  const handler = ctx.registered.routes.find(({ path }) => path === "/stations")?.handler;
  if (!handler) throw new Error("stations route missing");
  const output = fakeReply();
  await handler(routeRequest({ query }), output.reply);
  return output.state;
}

afterEach(() => vi.useRealTimers());

describe("canonical station route", () => {
  it("uses zoom+4 cells and an unwrapped antimeridian X", () => {
    expect(webMercatorCell(179.9, 0, 170, -170, 2).split("/")[0]).toBe("6");
    const west = webMercatorCell(179.9, 0, 170, -170, 2);
    const east = webMercatorCell(-179.9, 0, 170, -170, 2);
    expect(Number(east.split("/")[1])).toBeGreaterThanOrEqual(Number(west.split("/")[1]));
  });

  it("thins deterministically and serves immutable cursor pages", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    let upstream = [
      evidence({ at: now, spatialId: "station-a", longitude: 13.4 }),
      evidence({ at: now, spatialId: "station-b", longitude: 14.4 }),
    ];
    const ctx = context(async () => ({
      evidence: upstream,
      nextCursor: null,
      truncated: false,
      diagnostics: {
        candidateCount: upstream.length,
        servedCount: upstream.length,
        skippedCount: 0,
        quotaDeniedCount: 0,
        failureCount: 0,
      },
    }));
    setup(ctx);
    const query = {
      south: "52",
      west: "13",
      north: "53",
      east: "15",
      zoom: "8",
      pollutant: "pm25",
      limit: "1",
    };
    const first = await invoke(ctx, query);
    expect(first.payload).toMatchObject({
      type: "FeatureCollection",
      features: [{ id: expect.stringMatching(/^stn_1_/) }],
      nextCursor: expect.any(String),
      meta: { candidateCount: 2, servedCount: 1 },
    });
    const receiptFeatures = first.payload as {
      features: Array<{ properties: { contributors?: unknown } }>;
    };
    expect(receiptFeatures.features[0]?.properties.contributors).toEqual([
      {
        sourceId: "fixture-source",
        name: "Fixture source",
        publisher: { name: "Fixture authority" },
        url: "https://example.test/data",
        licensing: licensingFromDeclaration("CC-BY-4.0"),
        attributionText: "Fixture authority",
      },
    ]);
    const firstBody = first.payload as {
      features: Array<{ id: string; properties: { name: string } }>;
      nextCursor: string;
    };
    upstream = [evidence({ at: now, spatialId: "changed", longitude: 14.8 })];
    const second = await invoke(ctx, { ...query, cursor: firstBody.nextCursor });
    const secondBody = second.payload as {
      features: Array<{
        id: string;
        properties: { name: string; contributors?: { sourceId: string; name: string }[] };
      }>;
      nextCursor: null;
    };
    expect(secondBody.features).toHaveLength(1);
    expect(secondBody.features[0]?.id).not.toBe(firstBody.features[0]?.id);
    expect(secondBody.nextCursor).toBeNull();
    expect(
      [firstBody.features[0]?.properties.name, secondBody.features[0]?.properties.name].sort(),
    ).toEqual(["station-a", "station-b"]);
    expect(secondBody.features[0]?.properties.contributors).toMatchObject([
      { sourceId: "fixture-source", name: "Fixture source" },
    ]);
  });

  it("rejects a cursor bound to a different query", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const ctx = context(async () => ({
      evidence: [
        evidence({ at: now, spatialId: "station-a", longitude: 13.4 }),
        evidence({ at: now, spatialId: "station-b", longitude: 14.4 }),
      ],
      nextCursor: null,
      truncated: false,
      diagnostics: {
        candidateCount: 2,
        servedCount: 2,
        skippedCount: 0,
        quotaDeniedCount: 0,
        failureCount: 0,
      },
    }));
    setup(ctx);
    const base = { south: "52", west: "13", north: "53", east: "15", zoom: "8", limit: "1" };
    const first = await invoke(ctx, base);
    const cursor = (first.payload as { nextCursor: string }).nextCursor;
    const codec = ctx.cursorCodec;
    if (!codec) throw new Error("Missing cursor codec");
    const payload = codec.decode(cursor, "air-quality-stations-v1") as Record<string, unknown>;
    expect(payload.schemaRevision).toBe("air-quality-stations-2");
    const old = codec.encode(
      "air-quality-stations-v1",
      { ...payload, schemaRevision: "air-quality-stations-1" },
      60000,
    );
    expect(await invoke(ctx, { ...base, cursor: old })).toMatchObject({
      statusCode: 409,
      payload: { code: "CURSOR_EXPIRED" },
    });
    const invalid = await invoke(ctx, { ...base, pollutant: "pm10", cursor });
    expect(invalid).toMatchObject({ statusCode: 400, payload: { code: "INVALID_QUERY" } });
  });

  it("reports stale evidence when any served station is stale", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const stale = {
      ...evidence({ at: "2026-08-30T10:00:00.000Z", spatialId: "stale-station" }),
      validUntil: "2026-08-30T11:00:00.000Z",
    };
    const ctx = context(async () => ({
      evidence: [stale],
      nextCursor: null,
      truncated: false,
      diagnostics: {
        candidateCount: 1,
        servedCount: 1,
        skippedCount: 0,
        quotaDeniedCount: 0,
        failureCount: 0,
      },
    }));
    setup(ctx);

    const result = await invoke(ctx, {
      south: "52",
      west: "13",
      north: "53",
      east: "14",
      zoom: "8",
      pollutant: "pm25",
    });

    expect(result.payload).toMatchObject({
      features: [{ properties: { freshness: "stale" } }],
      meta: { warnings: expect.arrayContaining(["stale_evidence"]) },
    });
  });

  it("projects only comparable µg/m³ values onto the shared concentration scale", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const ctx = context(async () => ({
      evidence: [
        evidence({ at: now, spatialId: "mass-station", value: 0.012, unit: "mg/m3" }),
        evidence({
          at: now,
          spatialId: "volume-station",
          longitude: 13.8,
          value: 12,
          unit: "ppb",
        }),
      ],
      nextCursor: null,
      truncated: false,
      diagnostics: {
        candidateCount: 2,
        servedCount: 2,
        skippedCount: 0,
        quotaDeniedCount: 0,
        failureCount: 0,
      },
    }));
    setup(ctx);

    const result = await invoke(ctx, {
      south: "52",
      west: "13",
      north: "53",
      east: "14",
      zoom: "8",
      pollutant: "pm25",
    });

    expect(result.payload).toMatchObject({
      features: [{ properties: { value: 12, unit: "ug/m3" } }],
      meta: { skippedCount: 1 },
    });
  });

  it("breaks same-cell ties deterministically by freshness, class, mobile, basis, recency, priority, and observation id", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const earlier = "2026-08-30T11:30:00.000Z";
    const freshRefFixed = evidence({ at: now, spatialId: "winner-station", longitude: 13.405 });
    const freshRefOlder = evidence({ at: earlier, spatialId: "older-station", longitude: 13.405 });
    const freshMobile = {
      ...evidence({ at: now, spatialId: "mobile-station", longitude: 13.405 }),
      spatial: {
        ...evidence({ at: now, spatialId: "mobile-station", longitude: 13.405 }).spatial,
        mobile: true,
      },
    };
    const staleRef = {
      ...evidence({ at: now, spatialId: "stale-station", longitude: 13.405 }),
      validUntil: "2026-08-30T11:00:00.000Z",
    };
    const ctx = context(async () => ({
      evidence: [staleRef, freshMobile, freshRefOlder, freshRefFixed],
      nextCursor: null,
      truncated: false,
      diagnostics: {
        candidateCount: 4,
        servedCount: 4,
        skippedCount: 0,
        quotaDeniedCount: 0,
        failureCount: 0,
      },
    }));
    setup(ctx);

    const result = await invoke(ctx, {
      south: "52",
      west: "13",
      north: "53",
      east: "14",
      zoom: "8",
      pollutant: "pm25",
    });

    expect(result.payload).toMatchObject({
      features: [{ properties: { name: "winner-station" } }],
    });
  });

  it("truncates pages exceeding 2 MiB to the largest prefix that fits within the byte limit", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const longSuffix = "x".repeat(200);
    const sources = Array.from({ length: 6 }, (_, index) => ({
      sourceId: `src-${index}`,
      name: `Regional Environmental Monitoring Source ${index} `.padEnd(100, "a"),
      url: `https://example.test/data/source-${index}`,
      owner: `Regional Agency ${index} `.padEnd(80, "b"),
      licensing: licensingFromDeclaration("CC-BY-4.0"),
      methodologyUrl: null,
      attribution: `Regional Agency ${index} Attribution `.padEnd(120, "c"),
    }));
    const sourceIds = sources.map(({ sourceId }) => sourceId);
    const largeUpstream = Array.from({ length: 500 }, (_, index) => {
      const base = evidence({
        at: now,
        spatialId: `bulk-${index}`,
        latitude: 48 + (index % 25) * 0.2,
        longitude: 8 + Math.floor(index / 25) * 0.25,
      });
      return {
        ...base,
        sourceIds,
        originRecords: [{ sourceId: "src-0", recordId: `bulk-${index}` }],
        spatial: { ...base.spatial, name: `bulk-${index}-${longSuffix}` },
        sources,
      };
    });
    const provider: AirQualityProvider = {
      id: "fixture-provider",
      sourceIds,
      priority: 10,
      capabilities: new Set(["stations", "pollutants"]),
      coverage: { bbox: [-180, -90, 180, 90] },
      getStations: async () => ({
        evidence: largeUpstream,
        nextCursor: null,
        truncated: false,
        diagnostics: {
          candidateCount: largeUpstream.length,
          servedCount: largeUpstream.length,
          skippedCount: 0,
          quotaDeniedCount: 0,
          failureCount: 0,
        },
      }),
    };
    const loaded = integration(provider);
    loaded.manifest.dataSources = sourceIds.map((sourceId) => ({
      sourceId,
      name: sourceId,
      url: "https://example.test/data",
      providerCountry: "DE",
      providerPrivacyUrl: "https://example.test/privacy",
      licensing: {
        version: 1,
        bindings: [
          {
            scope: "data",
            subject: "Readings",
            license: { kind: "spdx", expression: "CC-BY-4.0" },
          },
        ],
      },
    }));
    const ctx = createMockIntegrationContext({ id: "air-quality" });
    Object.assign(ctx, {
      getIntegrationsByDomain: () => [loaded],
      upstreamRuntime: new MemoryUpstreamRuntime(),
      cursorCodec: createOpaqueCursorCodec("a".repeat(32), () => Date.parse(now)),
    });
    setup(ctx as typeof ctx & IntegrationContext);

    const first = await invoke(ctx as ReturnType<typeof context>, {
      south: "47",
      west: "7",
      north: "54",
      east: "15",
      zoom: "12",
      pollutant: "pm25",
      limit: "500",
    });
    expect(first.statusCode).toBe(200);
    const firstPayload = first.payload as {
      features: unknown[];
      nextCursor: string | null;
      meta: { truncated: boolean; servedCount: number };
    };
    const firstBytes = Buffer.byteLength(JSON.stringify(firstPayload));
    expect(firstBytes).toBeLessThanOrEqual(2 * 1_024 * 1_024);
    expect(firstPayload.features.length).toBeGreaterThan(0);
    expect(firstPayload.features.length).toBeLessThan(500);
    expect(firstPayload.meta.truncated).toBe(true);
    expect(firstPayload.meta.servedCount).toBe(firstPayload.features.length);
    expect(firstPayload.nextCursor).not.toBeNull();

    const second = await invoke(ctx as ReturnType<typeof context>, {
      south: "47",
      west: "7",
      north: "54",
      east: "15",
      zoom: "12",
      pollutant: "pm25",
      limit: "500",
      cursor: firstPayload.nextCursor ?? "",
    });
    const secondPayload = second.payload as {
      features: unknown[];
      nextCursor: string | null;
    };
    expect(firstPayload.features.length + secondPayload.features.length).toBe(500);
    expect(secondPayload.nextCursor).toBeNull();
  });
});
