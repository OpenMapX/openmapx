import { type LngLat, weatherIconIsDay } from "@openmapx/core";
import type { WeatherProvider } from "@openmapx/integration-framework";
import { createMockIntegrationContext } from "@openmapx/integration-framework/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setup } from "./index.js";

const COORDS: LngLat = [13.405, 52.52];

function mockOk(data: unknown) {
  return Response.json(data);
}

type LoadedWeatherProvider = WeatherProvider &
  Required<Pick<WeatherProvider, "getHourlyForecast" | "getDailyForecast">>;

function getProvider(): LoadedWeatherProvider {
  const ctx = createMockIntegrationContext();
  setup(ctx);
  const provider = ctx.registered.weather[0];
  if (!provider?.getHourlyForecast || !provider.getDailyForecast) {
    throw new Error("Open-Meteo provider was not registered with forecast methods");
  }
  return provider as LoadedWeatherProvider;
}

function currentResponse() {
  return {
    current: {
      time: "2026-03-10T10:00",
      temperature_2m: 9.5,
      relative_humidity_2m: 68,
      apparent_temperature: 7.2,
      is_day: 1,
      precipitation: 0.3,
      rain: 0.3,
      showers: 0,
      snowfall: 0,
      weather_code: 61,
      cloud_cover: 45,
      pressure_msl: 1011,
      surface_pressure: 1005,
      wind_speed_10m: 14,
      wind_direction_10m: 220,
      wind_gusts_10m: 30,
    },
  };
}

/** As Open-Meteo writes hours: Unix seconds. */
const unix = (utc: string) => Date.parse(`${utc}Z`) / 1000;

let mockFetch: ReturnType<typeof vi.fn>;

beforeEach(() => {
  mockFetch = vi.fn();
  vi.stubGlobal("fetch", mockFetch);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Open-Meteo weather provider", () => {
  it.each([
    [46800, "2026-03-09T23:00:00.000Z"],
    [-12600, "2026-03-10T15:30:00.000Z"],
    [0, "2026-03-10T12:00:00.000Z"],
  ])("reads local current time with the response offset of %i seconds", async (offset, time) => {
    const data = currentResponse();
    data.current.time = "2026-03-10T12:00";
    Reflect.deleteProperty(data.current, "is_day");
    mockFetch.mockResolvedValueOnce(mockOk({ ...data, utc_offset_seconds: offset }));
    const result = await getProvider().getCurrentWeather([174.76, -36.85]);
    expect(result.current.time).toBe(time);
    if (offset === 46800) {
      expect(weatherIconIsDay(result.current.isDay, result.current.time, result.location)).toBe(
        true,
      );
    }
  });

  it("keeps valid hours and days when required columns have gaps", async () => {
    const data = {
      ...currentResponse(),
      hourly: {
        time: [unix("2026-03-10T10:00"), unix("2026-03-10T11:00"), unix("2026-03-10T12:00")],
        temperature_2m: [null, 11, 12],
        weather_code: [1, 2],
      },
      daily: {
        time: ["2026-03-10", "2026-03-11", "2026-03-12"],
        temperature_2m_max: [null, 12, 13],
        temperature_2m_min: [2, 3],
        weather_code: [1, 2, 3],
      },
    };
    mockFetch.mockImplementation(() => mockOk(data));
    const provider = getProvider();
    expect((await provider.getHourlyForecast(COORDS, 24)).points).toEqual([
      { time: "2026-03-10T11:00:00.000Z", temperature: 11, weatherCode: 2 },
    ]);
    expect((await provider.getDailyForecast(COORDS, 7)).points).toEqual([
      { date: "2026-03-11", temperatureMax: 12, temperatureMin: 3, weatherCode: 2 },
    ]);
  });

  it("declines with no-data when all required forecast values are absent", async () => {
    mockFetch.mockImplementation(() =>
      mockOk({
        ...currentResponse(),
        hourly: { time: [unix("2026-03-10T10:00")], temperature_2m: [null], weather_code: [1] },
        daily: {
          time: ["2026-03-10"],
          temperature_2m_max: [null],
          temperature_2m_min: [2],
          weather_code: [1],
        },
      }),
    );
    await expect(getProvider().getHourlyForecast(COORDS, 24)).rejects.toMatchObject({
      reason: "no-data",
    });
    await expect(getProvider().getDailyForecast(COORDS, 7)).rejects.toMatchObject({
      reason: "no-data",
    });
  });

  it("declines missing required current measurements", async () => {
    const data = currentResponse();
    Reflect.set(data.current, "temperature_2m", null);
    mockFetch.mockResolvedValueOnce(mockOk(data));
    await expect(getProvider().getCurrentWeather(COORDS)).rejects.toThrow();
  });

  it("omits null or absent optional readings and preserves measured zeros", async () => {
    const data = {
      ...currentResponse(),
      hourly: {
        time: [unix("2026-03-10T10:00"), unix("2026-03-10T11:00")],
        temperature_2m: [10, 11],
        weather_code: [1, 2],
        precipitation: [null, 0],
      },
      daily: {
        time: ["2026-03-10"],
        weather_code: [1],
        temperature_2m_max: [12],
        temperature_2m_min: [4],
        precipitation_sum: [null],
      },
    };
    for (const key of [
      "apparent_temperature",
      "relative_humidity_2m",
      "pressure_msl",
      "wind_speed_10m",
      "wind_direction_10m",
      "wind_gusts_10m",
      "precipitation",
      "cloud_cover",
      "is_day",
    ]) {
      Reflect.set(data.current, key, null);
    }
    mockFetch.mockImplementation(() => mockOk(data));
    const provider = getProvider();
    expect((await provider.getCurrentWeather(COORDS)).current).toEqual({
      time: data.current.time,
      temperature: 9.5,
      weatherCode: 61,
    });
    const { points } = await provider.getHourlyForecast(COORDS, 2);
    expect(points[0]).toEqual({
      time: "2026-03-10T10:00:00.000Z",
      temperature: 10,
      weatherCode: 1,
    });
    expect(points[1]).toEqual({
      time: "2026-03-10T11:00:00.000Z",
      temperature: 11,
      weatherCode: 2,
      precipitation: 0,
    });
    expect((await provider.getDailyForecast(COORDS, 1)).points[0]).toEqual({
      date: "2026-03-10",
      weatherCode: 1,
      temperatureMax: 12,
      temperatureMin: 4,
    });
  });

  it("passes the upstream WMO weather_code through unchanged and maps current fields", async () => {
    mockFetch.mockResolvedValueOnce(mockOk(currentResponse()));

    const provider = getProvider();
    expect(provider.id).toBe("open-meteo");
    const res = await provider.getCurrentWeather(COORDS);

    expect(res.source).toBe("open-meteo");
    expect(res.location).toEqual(COORDS);
    expect(res.current).toEqual({
      temperature: 9.5,
      feelsLike: 7.2,
      humidity: 68,
      pressure: 1011, // pressure_msl, not surface_pressure
      windSpeed: 14,
      windDirection: 220,
      windGusts: 30,
      precipitation: 0.3,
      cloudCover: 45,
      weatherCode: 61, // passthrough, no remap
      isDay: true, // is_day === 1
      time: "2026-03-10T10:00",
    });
  });

  it("reports isDay false when is_day is 0", async () => {
    const data = currentResponse();
    data.current.is_day = 0;
    mockFetch.mockResolvedValueOnce(mockOk(data));
    expect((await getProvider().getCurrentWeather(COORDS)).current.isDay).toBe(false);
  });

  it("requests metric units (kmh wind, no temp/precip overrides) by default", async () => {
    mockFetch.mockResolvedValueOnce(mockOk(currentResponse()));
    await getProvider().getCurrentWeather(COORDS);

    const url = String(mockFetch.mock.calls[0]?.[0]);
    expect(url).toContain("latitude=52.52&longitude=13.405");
    expect(url).toContain("wind_speed_unit=kmh");
    expect(url).not.toContain("temperature_unit=fahrenheit");
    expect(url).not.toContain("precipitation_unit=inch");
    expect(url).toContain("timezone=auto");
  });

  it("forwards imperial unit params to the upstream URL", async () => {
    mockFetch.mockResolvedValueOnce(mockOk(currentResponse()));
    await getProvider().getCurrentWeather(COORDS, { units: "imperial" });

    const url = String(mockFetch.mock.calls[0]?.[0]);
    expect(url).toContain("temperature_unit=fahrenheit");
    expect(url).toContain("wind_speed_unit=mph");
    expect(url).toContain("precipitation_unit=inch");
  });

  it("maps the parallel hourly arrays into points and slices to the requested hours", async () => {
    const data = {
      ...currentResponse(),
      hourly: {
        time: [unix("2026-03-10T10:00"), unix("2026-03-10T11:00"), unix("2026-03-10T12:00")],
        temperature_2m: [10, 11, 12],
        precipitation_probability: [5, 20, 60],
        precipitation: [0, 0.1, 0.8],
        weather_code: [1, 2, 63],
        cloud_cover: [10, 40, 90],
        wind_speed_10m: [12, 14, 16],
        wind_direction_10m: [180, 190, 200],
        pressure_msl: [1015, 1014, 1012],
      },
    };
    mockFetch.mockResolvedValueOnce(mockOk(data));

    const hourly = await getProvider().getHourlyForecast(COORDS, 2);
    expect(hourly.source).toBe("open-meteo");

    expect(hourly.points).toHaveLength(2);
    expect(hourly.points[0]).toEqual({
      time: "2026-03-10T10:00:00.000Z",
      temperature: 10,
      weatherCode: 1,
      precipitationProbability: 5,
      precipitation: 0,
      windSpeed: 12,
      windDirection: 180,
      cloudCover: 10,
      pressure: 1015,
    });
    expect(hourly.points[1]?.weatherCode).toBe(2);
    const { searchParams } = new URL(String(mockFetch.mock.calls[0]?.[0]));
    expect(searchParams.get("hourly")).toContain("temperature_2m");
    // From the current hour, as instants.
    expect(searchParams.get("forecast_hours")).toBe("2");
    expect(searchParams.get("timeformat")).toBe("unixtime");
  });

  it("keeps a short optional column absent at that point", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk({
        ...currentResponse(),
        hourly: {
          time: [unix("2026-03-10T10:00"), unix("2026-03-10T11:00")],
          temperature_2m: [10, 11],
          precipitation_probability: [5, 20],
          precipitation: [0, 0.1],
          weather_code: [1, 2],
          cloud_cover: [10, 40],
          wind_speed_10m: [12, 14],
          wind_direction_10m: [180],
          pressure_msl: [1015, 1014],
        },
      }),
    );

    const { points } = await getProvider().getHourlyForecast(COORDS, 2);
    expect(points[0]?.windDirection).toBe(180);
    expect(points[1]).not.toHaveProperty("windDirection");
  });

  it("declines without failure when the response omits hourly data", async () => {
    mockFetch.mockResolvedValueOnce(mockOk(currentResponse()));
    await expect(getProvider().getHourlyForecast(COORDS, 12)).rejects.toMatchObject({
      reason: "no-data",
    });
  });

  it("maps daily arrays including sunrise/sunset and slices to the requested days", async () => {
    const data = {
      ...currentResponse(),
      daily: {
        time: ["2026-03-10", "2026-03-11", "2026-03-12"],
        weather_code: [61, 73, 0],
        temperature_2m_max: [12, 6, 15],
        temperature_2m_min: [4, -1, 7],
        precipitation_sum: [2.4, 5.1, 0],
        wind_speed_10m_max: [25, 30, 18],
        sunrise: ["2026-03-10T06:30", "2026-03-11T06:28", "2026-03-12T06:26"],
        sunset: ["2026-03-10T18:00", "2026-03-11T18:02", "2026-03-12T18:04"],
      },
    };
    mockFetch.mockResolvedValueOnce(mockOk(data));

    const daily = await getProvider().getDailyForecast(COORDS, 2);
    expect(daily.source).toBe("open-meteo");

    expect(daily.points).toHaveLength(2);
    expect(daily.points[0]).toEqual({
      date: "2026-03-10",
      weatherCode: 61,
      temperatureMax: 12,
      temperatureMin: 4,
      precipitationSum: 2.4,
      windSpeedMax: 25,
      sunrise: "2026-03-10T06:30",
      sunset: "2026-03-10T18:00",
    });
    expect(daily.points[1]?.weatherCode).toBe(73);
    expect(String(mockFetch.mock.calls[0]?.[0])).toContain("&daily=weather_code");
  });

  it("states the zone whose calendar days Open-Meteo reports", async () => {
    mockFetch.mockResolvedValueOnce(
      mockOk({
        ...currentResponse(),
        timezone: "Pacific/Auckland",
        daily: {
          time: ["2026-11-01"],
          weather_code: [3],
          temperature_2m_max: [17.9],
          temperature_2m_min: [7.6],
          precipitation_sum: [0],
          wind_speed_10m_max: [20],
          sunrise: ["2026-11-01T06:16"],
          sunset: ["2026-11-01T19:51"],
        },
      }),
    );

    const daily = await getProvider().getDailyForecast([174.7633, -36.8485], 1);

    expect(daily.points.map((p) => [p.date, p.timeZone])).toEqual([
      ["2026-11-01", "Pacific/Auckland"],
    ]);
  });

  it("declines without failure when the response omits daily data", async () => {
    mockFetch.mockResolvedValueOnce(mockOk(currentResponse()));
    await expect(getProvider().getDailyForecast(COORDS, 5)).rejects.toMatchObject({
      reason: "no-data",
    });
  });
});
