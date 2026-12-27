import { airQualityForecastResponseSchema } from "@openmapx/air-quality/api";
import type {
  AirQualityProvider,
  ForecastAirQualityQuery,
  IntegrationContext,
} from "@openmapx/integration-framework";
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

  describe("reusing what an equal request gathered", () => {
    /** Hourly values for the requested window, as the built-in sources supply them. */
    const hourly = async (query: ForecastAirQualityQuery) => {
      const start = Date.parse(query.evaluatedAt);
      const firstHour = Math.ceil(start / 3_600_000) * 3_600_000;
      return Array.from({ length: query.hours }, (_, hour) => firstHour + hour * 3_600_000)
        .filter((at) => at < start + query.hours * 3_600_000)
        .map((at) => evidence({ at: new Date(at).toISOString(), forecast: true, value: 55 }));
    };

    function forecasting(getForecast: AirQualityProvider["getForecast"]) {
      const ctx = context(getForecast);
      Object.assign(ctx, { upstreamRuntime: new MemoryUpstreamRuntime() });
      setup(ctx);
      const handler = ctx.registered.routes.find(({ path }) => path === "/forecast")?.handler;
      if (!handler) throw new Error("forecast route missing");
      const request = async (time?: string, query: Record<string, string> = {}) => {
        if (time) vi.setSystemTime(time);
        const output = fakeReply();
        await handler(
          routeRequest({ query: { lat: "52.52", lng: "13.405", hours: "3", ...query } }),
          output.reply,
        );
        return airQualityForecastResponseSchema.parse(output.state.payload);
      };
      return { ctx, request };
    }
    const starts = (response: { evidence: Array<{ forecastFor: string | null }> }) =>
      response.evidence.map(({ forecastFor }) => forecastFor?.slice(11, 16));

    it("asks again once another value has entered the window", async () => {
      vi.useFakeTimers();
      const getForecast = vi.fn(hourly);
      const { request } = forecasting(getForecast);

      expect(starts(await request("2026-08-30T10:59:00.000Z"))).toEqual([
        "11:00",
        "12:00",
        "13:00",
      ]);
      const next = await request("2026-08-30T11:01:00.000Z");
      expect(starts(next)).toEqual(["12:00", "13:00", "14:00"]);
      expect(next.meta.cache).toBe("miss");

      const reused = await request("2026-08-30T11:03:00.000Z");
      expect(reused).toMatchObject({
        window: { startAt: "2026-08-30T11:03:00.000Z", endAt: "2026-08-30T14:03:00.000Z" },
        meta: { cache: "fresh" },
      });
      expect(starts(reused)).toEqual(["12:00", "13:00", "14:00"]);
      expect(getForecast).toHaveBeenCalledTimes(2);
    });

    it("answers concurrent requests for their own windows", async () => {
      vi.useFakeTimers();
      const getForecast = vi.fn(async (query: ForecastAirQualityQuery) => {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        return hourly(query);
      });
      const { request } = forecasting(getForecast);

      const pending = [
        request("2026-08-30T10:59:59.700Z"),
        request("2026-08-30T10:59:59.900Z"),
        request("2026-08-30T11:00:00.100Z"),
      ];
      await vi.advanceTimersByTimeAsync(1_000);
      const responses = await Promise.all(pending);

      expect(responses.map(({ window }) => window.startAt)).toEqual([
        "2026-08-30T10:59:59.700Z",
        "2026-08-30T10:59:59.900Z",
        "2026-08-30T11:00:00.100Z",
      ]);
      expect(responses.map(starts)).toEqual([
        ["11:00", "12:00", "13:00"],
        ["11:00", "12:00", "13:00"],
        ["12:00", "13:00", "14:00"],
      ]);
      expect(getForecast).toHaveBeenCalledTimes(2);
    });

    it("asks again when another integration takes over the provider", async () => {
      vi.useFakeTimers();
      const { ctx, request } = forecasting(hourly);
      await request(now);

      const successor = vi.fn(hourly);
      const [entry] = ctx.getIntegrationsByDomain("air-quality");
      const provider = entry?.providers.get("air-quality")?.[0] as AirQualityProvider;
      Object.assign(ctx, {
        getIntegrationsByDomain: () => [
          { ...integration({ ...provider, getForecast: successor }), id: "successor" },
        ],
      });

      expect((await request()).meta.cache).toBe("miss");
      expect(successor).toHaveBeenCalledOnce();
    });

    it("asks again when a source that was left out for its health is back", async () => {
      vi.useFakeTimers();
      const getForecast = vi.fn(hourly);
      const { ctx, request } = forecasting(hourly);
      const [entry] = ctx.getIntegrationsByDomain("air-quality");
      const provider = entry?.providers.get("air-quality")?.[0] as AirQualityProvider;
      let state = "open";
      Object.assign(ctx, {
        getIntegrationsByDomain: () => [
          entry,
          integration({ ...provider, id: "recovering", getForecast }),
        ],
        providerHealth: {
          getSnapshot: async (id: string) => ({
            state: id === "recovering" ? state : "healthy",
            ownsHalfOpenProbe: false,
          }),
          recordSuccess: async () => undefined,
          recordFailure: async () => undefined,
        },
      });

      expect((await request(now)).meta.providersFailed).toEqual([
        { providerId: "recovering", code: "provider_unhealthy" },
      ]);
      state = "healthy";
      expect((await request()).meta.providersFailed).toEqual([]);
      expect(getForecast).toHaveBeenCalledOnce();
    });

    it("names the sources of the stored forecast it falls back to", async () => {
      vi.useFakeTimers();
      let down = false;
      const { request } = forecasting(async (query) => {
        if (down) throw new Error("offline");
        return hourly(query);
      });
      await request("2026-08-30T10:59:00.000Z");
      down = true;

      const kept = await request("2026-08-30T11:01:00.000Z");
      expect(starts(kept)).toEqual(["12:00", "13:00"]);
      expect(kept.meta).toMatchObject({
        cache: "fresh",
        providersServed: ["fixture-provider"],
        providersFailed: [{ providerId: "fixture-provider", code: "upstream_failure" }],
        warnings: ["partial_providers"],
      });
    });

    it("shares one call among equal requests while another source is left out", async () => {
      vi.useFakeTimers();
      const getForecast = vi.fn(hourly);
      const { ctx, request } = forecasting(getForecast);
      const [entry] = ctx.getIntegrationsByDomain("air-quality");
      const provider = entry?.providers.get("air-quality")?.[0] as AirQualityProvider;
      Object.assign(ctx, {
        getIntegrationsByDomain: () => [entry, integration({ ...provider, id: "suppressed" })],
        providerHealth: {
          getSnapshot: async (id: string) => ({
            state: id === "suppressed" ? "open" : "healthy",
            ownsHalfOpenProbe: false,
          }),
          recordSuccess: async () => undefined,
          recordFailure: async () => undefined,
        },
      });

      const responses = await Promise.all(Array.from({ length: 5 }, () => request(now)));

      expect(responses.map(starts)).toEqual(Array(5).fill(["12:00", "13:00", "14:00"]));
      expect(getForecast).toHaveBeenCalledOnce();
    });

    it("keeps the frames' status when a warning only concerns the request", async () => {
      vi.useFakeTimers();
      const { request } = forecasting(hourly);

      const first = await request(now, { countryCode: "FR" });
      const reused = await request(undefined, { countryCode: "FR" });

      expect(reused.meta).toMatchObject({
        cache: "fresh",
        warnings: ["jurisdiction_hint_mismatch"],
      });
      expect(first.frames.map(({ status }) => status)).toEqual(["ok", "ok", "ok"]);
      expect(reused.frames).toEqual(first.frames);
      expect(reused.status).toBe("ok");
    });
  });
});
