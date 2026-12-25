import { airQualityForecastResponseSchema } from "@openmapx/air-quality/api";
import type { AirQualityProvider, IntegrationContext } from "@openmapx/integration-framework";
import {
  createMockIntegrationContext,
  routeRequest,
} from "@openmapx/integration-framework/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryUpstreamRuntime } from "../../overlay-air-quality/test-helpers.js";

import { setup } from "../index.js";
import { evidence, fakeReply, integration } from "./fixtures.js";

const now = "2026-08-30T12:00:00.000Z";

function context(getForecast: AirQualityProvider["getForecast"]) {
  const provider: AirQualityProvider = {
    id: "fixture-provider",
    sourceIds: ["fixture-source"],
    priority: 10,
    capabilities: new Set(["forecast", "pollutants"]),
    coverage: { bbox: [-180, -90, 180, 90] },
    getForecast,
  };
  const ctx = createMockIntegrationContext({ id: "air-quality" });
  Object.assign(ctx, { getIntegrationsByDomain: () => [integration(provider)] });
  return ctx as typeof ctx & IntegrationContext;
}

afterEach(() => vi.useRealTimers());

describe("canonical forecast route", () => {
  it("groups provider-declared intervals into stable frames and series", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const ctx = context(async () => [
      evidence({ at: now, forecast: true, value: 55 }),
      evidence({ at: "2026-08-30T13:00:00.000Z", forecast: true, value: 40 }),
    ]);
    const runtime = new MemoryUpstreamRuntime();
    Object.assign(ctx, { upstreamRuntime: runtime });
    setup(ctx);
    const handler = ctx.registered.routes.find(({ path }) => path === "/forecast")?.handler;
    if (!handler) throw new Error("forecast route missing");
    const output = fakeReply();
    await handler(
      routeRequest({ query: { lat: "52.52", lng: "13.405", hours: "2" } }),
      output.reply,
    );

    expect(output.state.statusCode).toBe(200);
    expect([...runtime.values.keys()]).toContainEqual(
      expect.stringContaining("air-quality:forecast:v2:"),
    );
    const serialized = airQualityForecastResponseSchema.parse(
      JSON.parse(JSON.stringify(output.state.payload)),
    );
    for (const frame of serialized.evidence)
      expect(frame.sources).toEqual(evidence({ at: now }).sources);
    expect(output.state.payload).toMatchObject({
      status: "ok",
      window: { startAt: now, endAt: "2026-08-30T14:00:00.000Z", requestedHours: 2 },
      evidence: [{ forecastFor: now }, { forecastFor: "2026-08-30T13:00:00.000Z" }],
      series: [{ providerId: "fixture-provider", evidenceIds: expect.any(Array) }],
      frames: [
        { frameAt: now, status: "ok", primary: { indexId: expect.stringMatching(/^idx_1_/) } },
        {
          frameAt: "2026-08-30T13:00:00.000Z",
          status: "ok",
          primary: { indexId: expect.stringMatching(/^idx_1_/) },
        },
      ],
    });
  });

  it("marks provider failures unavailable without inventing frames", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const ctx = context(async () => {
      throw new Error("offline");
    });
    setup(ctx);
    const handler = ctx.registered.routes.find(({ path }) => path === "/forecast")?.handler;
    const output = fakeReply();
    await handler?.(
      routeRequest({ query: { lat: "52.52", lng: "13.405", hours: "2" } }),
      output.reply,
    );
    expect(output.state.payload).toMatchObject({
      status: "unavailable",
      evidence: [],
      frames: [{ frameAt: now, status: "unavailable", primary: null }],
      meta: { warnings: ["partial_providers"] },
    });
  });

  it("marks a frame partial when it contains valid secondary evidence but no headline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const secondary = evidence({
      at: now,
      forecast: true,
      providerId: "eccc-aqhi",
      sourceId: "eccc-aqhi-geomet",
      spatialId: "ECCC-FCWYG",
    });
    secondary.series = [];
    secondary.publishedIndices = [
      {
        indexId: "idx_1_1234567890123456789012345678901234567890123",
        methodId: "eccc-geomet-aqhi-forecast-method-unspecified",
        methodRevision: "eccc-geomet-aqhi-collections-2026-08-30",
        claimedStandardId: null,
        value: 2.7,
        displayValue: "2.7",
        categoryId: "eccc-published-aqhi-method-unspecified",
        dominantPollutants: [],
      },
    ];
    secondary.spatial = {
      kind: "community",
      id: "ECCC-FCWYG",
      name: "Toronto Downtown",
      coordinates: [-79.3969444, 43.6758333],
      timeZone: null,
      distanceMeters: 1_200,
      stationClass: null,
      mobile: null,
      coversRequestedPoint: false,
      coverageMethod: "nearest-community",
    };
    const ctx = context(async () => [secondary]);
    setup(ctx);
    const handler = ctx.registered.routes.find(({ path }) => path === "/forecast")?.handler;
    const output = fakeReply();
    await handler?.(
      routeRequest({ query: { lat: "43.67", lng: "-79.39", hours: "2", country: "CA" } }),
      output.reply,
    );

    expect(output.state.payload).toMatchObject({
      status: "partial",
      evidence: [{ spatial: { coversRequestedPoint: false } }],
      frames: [{ frameAt: now, status: "partial", primary: null }],
    });
  });

  it("serves fresh cached forecasts without calling upstream again and falls back to stale on outage", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    let fail = false;
    const getForecast = vi.fn(async () => {
      if (fail) throw new Error("connection reset");
      return [
        evidence({ at: now, forecast: true, value: 55 }),
        evidence({ at: "2026-08-30T13:00:00.000Z", forecast: true, value: 40 }),
      ];
    });
    let runtimeNow = Date.parse(now);
    const ctx = context(getForecast);
    Object.assign(ctx, { upstreamRuntime: new MemoryUpstreamRuntime(() => runtimeNow) });
    setup(ctx);
    const handler = ctx.registered.routes.find(({ path }) => path === "/forecast")?.handler;
    if (!handler) throw new Error("forecast route missing");

    const invokeOnce = async () => {
      const output = fakeReply();
      await handler(
        routeRequest({ query: { lat: "52.52", lng: "13.405", hours: "2" } }),
        output.reply,
      );
      return output.state;
    };

    const first = await invokeOnce();
    expect(first.statusCode).toBe(200);
    expect(first.payload).toMatchObject({ status: "ok", meta: { cache: "miss" } });
    expect(getForecast).toHaveBeenCalledTimes(1);

    fail = true;
    const second = await invokeOnce();
    expect(second.statusCode).toBe(200);
    expect(second.payload).toMatchObject({ status: "ok", meta: { cache: "fresh" } });
    expect(getForecast).toHaveBeenCalledTimes(1);
    airQualityForecastResponseSchema.parse(JSON.parse(JSON.stringify(second.payload)));

    runtimeNow += 20 * 60_000;
    vi.setSystemTime(runtimeNow);
    const stale = await invokeOnce();
    expect(stale.statusCode).toBe(200);
    expect(stale.payload).toMatchObject({
      status: "partial",
      evidence: [{ forecastFor: "2026-08-30T13:00:00.000Z" }],
      meta: {
        cache: "stale",
        warnings: expect.arrayContaining(["stale_cache", "partial_providers"]),
      },
    });
    expect(getForecast).toHaveBeenCalledTimes(2);
  });

  it("coalesces 50 concurrent cold requests into one upstream call and isolates caller abort", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    let releaseUpstream: (() => void) | undefined;
    const getForecast = vi.fn(
      () =>
        new Promise<ReturnType<typeof evidence>[]>((resolve) => {
          releaseUpstream = () =>
            resolve([
              evidence({ at: now, forecast: true, value: 55 }),
              evidence({ at: "2026-08-30T13:00:00.000Z", forecast: true, value: 40 }),
            ]);
        }),
    );
    const ctx = context(getForecast);
    Object.assign(ctx, { upstreamRuntime: new MemoryUpstreamRuntime(() => Date.parse(now)) });
    setup(ctx);
    const handler = ctx.registered.routes.find(({ path }) => path === "/forecast")?.handler;
    if (!handler) throw new Error("forecast route missing");

    const aborted = new AbortController();
    const abortedReply = fakeReply();
    const abortedPromise = handler(
      routeRequest({ query: { lat: "52.52", lng: "13.405", hours: "2" }, signal: aborted.signal }),
      abortedReply.reply,
    );
    const siblingReplies = Array.from({ length: 49 }, () => fakeReply());
    const siblingPromises = siblingReplies.map((out) =>
      handler(routeRequest({ query: { lat: "52.52", lng: "13.405", hours: "2" } }), out.reply),
    );

    await vi.waitFor(() => expect(releaseUpstream).toBeDefined());
    aborted.abort(new Error("client_disconnected"));
    await abortedPromise;
    expect(abortedReply.state.statusCode).toBe(502);

    releaseUpstream?.();
    await Promise.all(siblingPromises);

    expect(getForecast).toHaveBeenCalledTimes(1);
    for (const out of siblingReplies) {
      expect(out.state.statusCode).toBe(200);
      expect(out.state.payload).toMatchObject({ status: "ok" });
    }
  });

  it("does not poison cache or singleflight after a cold upstream failure", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    let fail = true;
    const getForecast = vi.fn(async () => {
      if (fail) throw new Error("upstream_down");
      return [evidence({ at: now, forecast: true, value: 30 })];
    });
    const ctx = context(getForecast);
    Object.assign(ctx, { upstreamRuntime: new MemoryUpstreamRuntime(() => Date.parse(now)) });
    setup(ctx);
    const handler = ctx.registered.routes.find(({ path }) => path === "/forecast")?.handler;
    if (!handler) throw new Error("forecast route missing");

    const coldFail = fakeReply();
    await handler(
      routeRequest({ query: { lat: "52.52", lng: "13.405", hours: "2" } }),
      coldFail.reply,
    );
    expect(coldFail.state.payload).toMatchObject({ status: "unavailable", evidence: [] });

    fail = false;
    const recovered = fakeReply();
    await handler(
      routeRequest({ query: { lat: "52.52", lng: "13.405", hours: "2" } }),
      recovered.reply,
    );
    expect(recovered.state.payload).toMatchObject({ status: "ok", meta: { cache: "miss" } });
    expect(getForecast).toHaveBeenCalledTimes(2);
  });
});
