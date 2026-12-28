import {
  createMockIntegrationContext,
  fakeHttpClient,
  httpStatus,
} from "@openmapx/integration-framework/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryUpstreamRuntime } from "../overlay-air-quality/test-helpers.js";

import { createOpenMeteoAirQualityProvider, OpenMeteoProviderError } from "./provider.js";

function response(firstHour = "2026-08-29T12:00:00Z", length = 27) {
  const time = Array.from({ length }, (_, index) =>
    new Date(Date.parse(firstHour) + index * 3_600_000).toISOString().slice(0, 16),
  );
  const values = time.map((_, index) => 10 + index / 10);
  const units = {
    time: "iso8601",
    interval: "seconds",
    pm10: "μg/m³",
    pm2_5: "μg/m³",
    carbon_monoxide: "μg/m³",
    nitrogen_dioxide: "μg/m³",
    sulphur_dioxide: "μg/m³",
    ozone: "μg/m³",
    european_aqi: "EAQI",
    us_aqi: "USAQI",
  };
  return {
    latitude: 52.5,
    longitude: 13.375,
    elevation: 40,
    generationtime_ms: 1.2,
    utc_offset_seconds: 0,
    timezone: "GMT",
    timezone_abbreviation: "GMT",
    current_units: units,
    current: {
      time: "2026-08-30T12:00",
      interval: 3_600,
      pm10: 18.4,
      pm2_5: 9.7,
      carbon_monoxide: 142,
      nitrogen_dioxide: 12.5,
      sulphur_dioxide: 1.8,
      ozone: 76,
      european_aqi: 31,
      us_aqi: 42,
    },
    hourly_units: units,
    hourly: {
      time,
      pm10: values,
      pm2_5: values,
      carbon_monoxide: values,
      nitrogen_dioxide: values,
      sulphur_dioxide: values,
      ozone: values,
      european_aqi: values,
      us_aqi: values,
    },
  };
}

const attribution =
  '<a href="https://open-meteo.com/">Open-Meteo</a> and CAMS ENSEMBLE data providers';
const call = { signal: new AbortController().signal, deadlineAt: Date.now() + 3_000 };

afterEach(() => vi.useRealTimers());

describe("Open-Meteo modeled air-quality provider", () => {
  it("preserves CAMS grid provenance and keeps native AQIs unverified", async () => {
    const http = fakeHttpClient({ "air-quality": response() });
    const ctx = createMockIntegrationContext({ http });
    const provider = createOpenMeteoAirQualityProvider(ctx);
    const result = await provider.getCurrent?.(
      { latitude: 52.52, longitude: 13.4, evaluatedAt: "2026-08-30T12:00:00.000Z" },
      call,
    );

    expect(result).toHaveLength(1);
    expect(result?.[0]).toMatchObject({
      providerId: "open-meteo-air-quality",
      basis: "model",
      qualityStatus: "estimated",
      spatial: {
        kind: "grid-cell",
        coordinates: [13.375, 52.5],
        timeZone: "GMT",
        coversRequestedPoint: true,
      },
      sources: [
        {
          sourceId: "open-meteo-air-quality",
          attribution,
          licensing: {
            bindings: [
              { license: { expression: "CC-BY-4.0" } },
              { attribution: { compactText: attribution } },
            ],
          },
        },
      ],
      publishedIndices: [
        { methodId: "open-meteo-european-aqi", claimedStandardId: null },
        { methodId: "open-meteo-us-aqi", claimedStandardId: null },
      ],
    });
    expect(result?.[0]?.series.find(({ pollutant }) => pollutant === "pm25")?.samples).toHaveLength(
      25,
    );
    expect(http.calls[0]?.options).toMatchObject({
      params: { timezone: "GMT", past_hours: 24, forecast_hours: 1 },
      maxBytes: 524_288,
      redirect: "error",
    });
  });

  it("emits one declared-cadence evidence interval per forecast frame", async () => {
    const ctx = createMockIntegrationContext({
      http: fakeHttpClient({ "air-quality": response() }),
    });
    const result = await createOpenMeteoAirQualityProvider(ctx).getForecast?.(
      {
        latitude: 52.52,
        longitude: 13.4,
        evaluatedAt: "2026-08-30T12:00:00.000Z",
        hours: 2,
      },
      call,
    );
    for (const frame of result ?? []) expect(frame.sources[0]?.attribution).toBe(attribution);
    expect(result?.map(({ forecastFor }) => forecastFor)).toEqual([
      "2026-08-30T12:00:00.000Z",
      "2026-08-30T13:00:00.000Z",
    ]);
    expect(
      result?.every(
        ({ validUntil, forecastFor }) =>
          Date.parse(validUntil ?? "") - Date.parse(forecastFor ?? "") === 3_600_000,
      ),
    ).toBe(true);
  });

  it("still covers the requested window when it reuses an earlier answer", async () => {
    vi.useFakeTimers();
    let down = false;
    // As upstream does, count the hours from the current full hour.
    const http = fakeHttpClient(({ options }) => {
      if (down) return httpStatus(503);
      const { past_hours: past, forecast_hours: ahead } = options?.params as Record<string, number>;
      const hour = Math.floor(Date.now() / 3_600_000) - (past ?? 0);
      return response(new Date(hour * 3_600_000).toISOString(), (past ?? 0) + (ahead ?? 0));
    });
    const provider = createOpenMeteoAirQualityProvider(
      Object.assign(createMockIntegrationContext({ http }), {
        upstreamRuntime: new MemoryUpstreamRuntime(),
      }),
    );
    const startsAt = async (evaluatedAt: string) => {
      vi.setSystemTime(evaluatedAt);
      const result = await provider.getForecast?.(
        { latitude: 52.52, longitude: 13.4, evaluatedAt, hours: 3 },
        call,
      );
      return result?.map(({ forecastFor }) => forecastFor?.slice(11, 16));
    };

    expect(await startsAt("2026-08-30T11:59:00.000Z")).toEqual(["12:00", "13:00", "14:00"]);
    expect(await startsAt("2026-08-30T12:01:00.000Z")).toEqual(["13:00", "14:00", "15:00"]);
    expect(http.calls).toHaveLength(1);
    down = true;
    expect(await startsAt("2026-08-30T17:58:00.000Z")).toEqual(["18:00", "19:00", "20:00"]);
  });

  it("leaves out an hour without any pollutant value", async () => {
    const data = response();
    const until = (hour: string) =>
      data.hourly.time.map((time) => (time.slice(0, 13) <= `2026-08-30T${hour}` ? 10 : null));
    const others = Object.keys(data.hourly).filter((field) => field !== "time" && field !== "pm10");
    const hourly = {
      ...data.hourly,
      ...Object.fromEntries(others.map((field) => [field, until("13")])),
      pm10: until("12"),
    };
    const ctx = createMockIntegrationContext({
      http: fakeHttpClient({ "air-quality": { ...data, hourly } }),
    });
    const result = await createOpenMeteoAirQualityProvider(ctx).getForecast?.(
      { latitude: 52.52, longitude: 13.4, evaluatedAt: "2026-08-30T12:00:00.000Z", hours: 3 },
      call,
    );
    expect(result?.map(({ forecastFor }) => forecastFor)).toEqual([
      "2026-08-30T12:00:00.000Z",
      "2026-08-30T13:00:00.000Z",
    ]);
  });

  it.each(["array length", "undocumented unit"])("rejects invalid %s", async (kind) => {
    const malformed = response();
    if (kind === "array length") malformed.hourly.pm2_5.pop();
    else malformed.hourly_units.pm2_5 = "ppm";
    const ctx = createMockIntegrationContext({
      http: fakeHttpClient({ "air-quality": malformed }),
    });
    await expect(
      createOpenMeteoAirQualityProvider(ctx).getCurrent?.(
        { latitude: 52.52, longitude: 13.4, evaluatedAt: "2026-08-30T12:00:00.000Z" },
        call,
      ),
    ).rejects.toBeInstanceOf(OpenMeteoProviderError);
  });
});
