import type { LngLat } from "@openmapx/core";
import type { WeatherProvider } from "@openmapx/integration-framework";
import {
  createMockIntegrationContext,
  fakeHttpClient,
  httpStatus,
} from "@openmapx/integration-framework/testing";
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { owmIdToWmo, setup } from "./index.js";

const COORDS: LngLat = [13.405, 52.52];

function mockOk(data: unknown) {
  return Response.json(data);
}

type LoadedWeatherProvider = WeatherProvider &
  Required<Pick<WeatherProvider, "getHourlyForecast" | "getDailyForecast">>;

function getProvider(
  config: Record<string, unknown> = { apiKey: "test-owm-key" },
): LoadedWeatherProvider {
  const ctx = createMockIntegrationContext({ config, http });
  setup(ctx);
  const provider = ctx.registered.weather[0];
  if (!provider?.getHourlyForecast || !provider.getDailyForecast) {
    throw new Error("OpenWeatherMap provider was not registered with forecast methods");
  }
  return provider as LoadedWeatherProvider;
}

function currentResponse() {
  return {
    dt: 1_741_600_800, // 2025-03-10T10:00:00Z
    main: { temp: 8.4, feels_like: 6.1, humidity: 72, pressure: 1012 },
    wind: { speed: 4, deg: 220, gust: 7 },
    clouds: { all: 40 },
    weather: [{ id: 500, icon: "10d" }],
    rain: { "1h": 0.5 },
    sys: { sunrise: 1_741_584_000, sunset: 1_741_624_800 },
  };
}

function forecastResponse() {
  return {
    list: [
      {
        dt: 1_741_600_800,
        main: { temp: 8, feels_like: 6, humidity: 70, pressure: 1010 },
        wind: { speed: 5, deg: 200, gust: 8 },
        clouds: { all: 50 },
        weather: [{ id: 803 }],
        pop: 0.4,
        rain: { "3h": 0.6 },
        dt_txt: "2025-03-10 10:00:00",
      },
      {
        dt: 1_741_611_600,
        main: { temp: 12, feels_like: 11, humidity: 60, pressure: 1009 },
        wind: { speed: 3, deg: 210, gust: 6 },
        clouds: { all: 20 },
        weather: [{ id: 800 }],
        pop: 0.1,
        dt_txt: "2025-03-10 13:00:00",
      },
      {
        dt: 1_741_687_200, // next day
        main: { temp: 5, feels_like: 3, humidity: 80, pressure: 1005 },
        wind: { speed: 6, deg: 180, gust: 10 },
        clouds: { all: 90 },
        weather: [{ id: 601 }],
        pop: 0.8,
        snow: { "3h": 2 },
        dt_txt: "2025-03-11 10:00:00",
      },
    ],
  };
}

/** Called with each request URL, query included; answers like fetch. */
let mockFetch: Mock<(input: unknown) => unknown>;
const http = fakeHttpClient(async ({ url, options }) => {
  const requestUrl = new URL(url);
  for (const [name, value] of Object.entries(options?.params ?? {})) {
    if (value !== undefined) requestUrl.searchParams.set(name, String(value));
  }
  const response = (await mockFetch(requestUrl.toString())) as Response;
  return response.ok ? response.json() : httpStatus(response.status);
});

beforeEach(() => {
  mockFetch = vi.fn<(input: unknown) => unknown>();
});

describe("owmIdToWmo condition mapping", () => {
  it.each([
    [200, 95], // thunderstorm with light rain
    [210, 95], // light thunderstorm
    [212, 97], // heavy thunderstorm
    [230, 95], // thunderstorm with drizzle
    [300, 51], // light drizzle
    [301, 53], // drizzle
    [302, 55], // heavy drizzle
    [311, 53], // drizzle rain
    [314, 55], // heavy shower rain and drizzle
    [321, 53], // shower drizzle
    [500, 61], // light rain
    [501, 63], // moderate rain
    [502, 65], // heavy rain
    [503, 65],
    [504, 65], // extreme rain
    [511, 66], // freezing rain
    [520, 80], // light shower rain
    [521, 81], // shower rain
    [522, 82], // heavy shower rain
    [600, 71], // light snow
    [601, 73], // snow
    [602, 75], // heavy snow
    [611, 69], // sleet
    [612, 83], // light sleet showers
    [613, 84], // sleet showers
    [615, 68], // light rain and snow
    [616, 69], // rain and snow
    [620, 85], // light snow showers
    [622, 86], // heavy snow showers
    [701, 10], // mist
    [711, 4], // smoke
    [721, 5], // haze
    [731, 6], // dust whirls
    [741, 45], // fog
    [761, 6], // dust
    [762, 762], // preserve unsupported ash, squall and tornado codes as unknown
    [771, 771],
    [781, 781],
    [800, 0], // clear
    [801, 1], // few clouds
    [802, 2], // scattered clouds
    [803, 3], // broken clouds
    [804, 3], // overcast
  ])("maps OWM id %i to WMO code %i", (id, expected) => {
    expect(owmIdToWmo(id)).toBe(expected);
  });
});

describe("OpenWeatherMap weather provider", () => {
  it("preserves severe precipitation across current, hourly and daily reports", async () => {
    const forecast = forecastResponse();
    for (const point of forecast.list) point.weather = [{ id: 504 }];
    mockFetch
      .mockResolvedValueOnce(mockOk({ ...currentResponse(), weather: [{ id: 504 }] }))
      .mockImplementation(() => mockOk(forecast));
    const provider = getProvider();
    expect((await provider.getCurrentWeather(COORDS)).current.weatherCode).toBe(65);
    expect((await provider.getHourlyForecast(COORDS, 12)).points[0]?.weatherCode).toBe(65);
    expect((await provider.getDailyForecast(COORDS, 2)).points[0]?.weatherCode).toBe(65);
  });

  it("omits unpublished OWM measurements in current and forecasts", async () => {
    const data = forecastResponse();
    for (const entry of data.list) {
      Reflect.deleteProperty(entry, "rain");
      Reflect.deleteProperty(entry, "snow");
      Reflect.deleteProperty(entry, "pop");
      Reflect.deleteProperty(entry, "wind");
      Reflect.deleteProperty(entry, "clouds");
      Reflect.deleteProperty(entry.main, "pressure");
    }
    mockFetch.mockImplementation(() => mockOk(data));
    const provider = getProvider();
    for (const point of (await provider.getHourlyForecast(COORDS, 6, { units: "imperial" }))
      .points) {
      expect(Object.keys(point).sort()).toEqual([
        "precipitation",
        "temperature",
        "time",
        "weatherCode",
      ]);
      expect(point.precipitation).toBe(0);
    }
    for (const point of (await provider.getDailyForecast(COORDS, 2)).points) {
      expect(point.precipitationSum).toBe(0);
      expect(Object.hasOwn(point, "windSpeedMax")).toBe(false);
    }
    const current = currentResponse();
    for (const key of ["rain", "wind", "clouds", "sys"]) Reflect.deleteProperty(current, key);
    for (const key of ["feels_like", "humidity", "pressure"])
      Reflect.deleteProperty(current.main, key);
    mockFetch.mockResolvedValueOnce(mockOk(current));
    expect((await provider.getCurrentWeather(COORDS)).current).toEqual({
      temperature: 8.4,
      weatherCode: 61,
      isDay: true,
      time: new Date(current.dt * 1000).toISOString(),
    });
  });

  it("keeps zero gusts and omits day/night without sunrise or an icon variant", async () => {
    const data = currentResponse();
    data.wind.gust = 0;
    Reflect.deleteProperty(data, "sys");
    for (const weather of data.weather) Reflect.deleteProperty(weather, "icon");
    mockFetch.mockResolvedValueOnce(mockOk(data));
    const { current } = await getProvider().getCurrentWeather(COORDS);
    expect(current.windGusts).toBe(0);
    expect(current).not.toHaveProperty("isDay");
  });

  it("declines missing required temperatures and conditions instead of inventing clear weather", async () => {
    expect(() => owmIdToWmo(999)).toThrow();
    expect(() => owmIdToWmo(603)).toThrow();
    const current = currentResponse();
    current.weather = [];
    mockFetch.mockResolvedValueOnce(mockOk(current));
    await expect(getProvider().getCurrentWeather(COORDS)).rejects.toThrow();
    const forecast = forecastResponse();
    for (const entry of forecast.list) Reflect.set(entry.main, "temp", null);
    mockFetch.mockImplementation(() => mockOk(forecast));
    await expect(getProvider().getHourlyForecast(COORDS, 6)).rejects.toMatchObject({
      reason: "no-data",
    });
    await expect(getProvider().getDailyForecast(COORDS, 2)).rejects.toMatchObject({
      reason: "no-data",
    });
  });

  it.each(["temperature", "condition"])(
    "keeps other forecast steps without a required %s",
    async (missing) => {
      const data = forecastResponse();
      const first = data.list[0];
      if (!first) throw new Error("Missing fixture point");
      if (missing === "temperature") Reflect.set(first.main, "temp", null);
      else first.weather = [];
      mockFetch.mockImplementation(() => mockOk(data));
      const provider = getProvider();
      expect((await provider.getHourlyForecast(COORDS, 12)).points).toHaveLength(
        data.list.length - 1,
      );
      expect((await provider.getDailyForecast(COORDS, 7)).points.map((p) => p.date)).toEqual([
        "2025-03-11",
      ]);
    },
  );

  it("does not register when no apiKey is configured", () => {
    const ctx = createMockIntegrationContext({ config: {} });
    setup(ctx);
    expect(ctx.registered.weather).toHaveLength(0);
  });

  it("maps current weather and sums rain+snow precipitation", async () => {
    mockFetch.mockResolvedValueOnce(mockOk(currentResponse()));

    const provider = getProvider();
    expect(provider.id).toBe("openweathermap");
    const res = await provider.getCurrentWeather(COORDS);

    expect(res.source).toBe("openweathermap");
    expect(res.location).toEqual(COORDS);
    expect(res.current).toMatchObject({
      temperature: 8.4,
      feelsLike: 6.1,
      humidity: 72,
      pressure: 1012,
      windDirection: 220,
      precipitation: 0.5,
      cloudCover: 40,
      weatherCode: 61, // id 500 -> 61
      isDay: true, // dt is between sunrise and sunset
      time: "2025-03-10T10:00:00.000Z",
    });
    // metric: m/s -> km/h (4 * 3.6, gust 7 * 3.6)
    expect(res.current.windSpeed).toBeCloseTo(14.4, 5);
    expect(res.current.windGusts).toBeCloseTo(25.2, 5);

    const url = String(mockFetch.mock.calls[0]?.[0]);
    expect(url).toContain("/weather?lat=52.52&lon=13.405");
    expect(url).toContain("appid=test-owm-key");
    expect(url).toContain("units=metric");
  });

  it("keeps wind unscaled for imperial and forwards units in the URL", async () => {
    mockFetch.mockResolvedValueOnce(mockOk(currentResponse()));

    const res = await getProvider().getCurrentWeather(COORDS, { units: "imperial" });

    // OWM returns the requested units already; imperial wind is mph (multiplier 1).
    expect(res.current.windSpeed).toBe(4);
    expect(res.current.windGusts).toBe(7);
    expect(String(mockFetch.mock.calls[0]?.[0])).toContain("units=imperial");
  });

  it("derives isDay from the icon suffix when sunrise/sunset are absent", async () => {
    const data = currentResponse();
    data.sys = { sunrise: 0, sunset: 0 };
    data.weather = [{ id: 803, icon: "04n" }];
    mockFetch.mockResolvedValueOnce(mockOk(data));

    const res = await getProvider().getCurrentWeather(COORDS);
    expect(res.current.isDay).toBe(false);
  });

  it("maps hourly forecast steps with rounded precipitation probability", async () => {
    mockFetch.mockResolvedValueOnce(mockOk(forecastResponse()));

    const hourly = await getProvider().getHourlyForecast(COORDS, 9);
    expect(hourly.source).toBe("openweathermap");

    expect(hourly.points).toHaveLength(3);
    expect(hourly.points[0]).toMatchObject({
      time: "2025-03-10T10:00:00.000Z",
      temperature: 8,
      weatherCode: 3, // id 803 -> 3
      precipitationProbability: 40, // 0.4 -> 40
      precipitation: 0.6,
      windDirection: 200,
      cloudCover: 50,
      pressure: 1010,
    });
    expect(hourly.points[0]?.windSpeed).toBeCloseTo(18, 5); // 5 m/s -> km/h
    // snow-only entry uses the 3h snow accumulation.
    expect(hourly.points[2]?.precipitation).toBe(2);
    expect(String(mockFetch.mock.calls[0]?.[0])).toContain("/forecast?");
  });

  it.each([
    [520, 502, 0.8, 0.8, 65], // heavy rain beats a light shower despite the lower WMO code
    [502, 520, 0.8, 0.8, 65],
    [504, 212, 1, 1, 97], // heavy thunderstorm
    [800, 701, 0, 0, 10], // mist
    [800, 781, 0, 0, 781], // keep the unsupported tornado code
    [800, 741, null, null, 45], // both probabilities missing
    [500, 212, 0.8, 0.5, 61], // higher probability still wins
  ] as const)(
    "chooses the daily condition for OWM %i and %i at probabilities %s and %s",
    async (first, second, firstPop, secondPop, expected) => {
      const step = (hour: number, id: number, pop: number | null) => ({
        dt: 1_741_600_800 + hour * 3600,
        main: { temp: 8 },
        weather: [{ id }],
        pop,
      });
      mockFetch.mockResolvedValueOnce(
        mockOk({ list: [step(0, first, firstPop), step(3, second, secondPop)] }),
      );
      const daily = await getProvider().getDailyForecast(COORDS, 1);
      expect(daily.points[0]?.weatherCode).toBe(expected);
    },
  );

  it.each([
    { codes: [701, 800, 800], pops: [0, 0, 0], expected: 0 },
    { codes: [800, 800, 804], pops: [0, 0, 0], expected: 0 },
    { codes: [800, 800, 800, 800, 800, 800, 800, 804], pops: Array(8).fill(0.1), expected: 0 },
    { codes: [800, 800, 804], pops: [0, 0.1, 0.1], expected: 3 },
    { codes: [800, 800, 804], pops: [0.1, 0, 0.1], expected: 3 },
  ])(
    "uses the prevailing sky for $codes tied at highest probability in $pops",
    async ({ codes, pops, expected }) => {
      const list = codes.map((id, i) => ({
        dt: Date.parse("2025-03-10T00:00:00Z") / 1000 + i * 3 * 3600,
        main: { temp: 8 },
        weather: [{ id }],
        pop: pops[i],
      }));
      mockFetch.mockResolvedValueOnce(mockOk({ list }));
      expect((await getProvider().getDailyForecast(COORDS, 1)).points[0]?.weatherCode).toBe(
        expected,
      );
    },
  );

  it("aggregates daily summaries using the highest-pop dominant code", async () => {
    mockFetch.mockResolvedValueOnce(mockOk(forecastResponse()));

    const daily = await getProvider().getDailyForecast(COORDS, 7);
    expect(daily.source).toBe("openweathermap");

    expect(daily.points).toHaveLength(2);
    const day1 = daily.points[0];
    expect(day1?.date).toBe("2025-03-10");
    expect(day1?.temperatureMin).toBe(8);
    expect(day1?.temperatureMax).toBe(12);
    expect(day1?.precipitationSum).toBeCloseTo(0.6, 5);
    expect(day1?.windSpeedMax).toBeCloseTo(18, 5); // max(5,3) m/s -> km/h
    // pop 0.4 (id 803) beats pop 0.1 (id 800) -> dominant code 803 -> WMO 3
    expect(day1?.weatherCode).toBe(3);

    const day2 = daily.points[1];
    expect(day2?.date).toBe("2025-03-11");
    expect(day2?.weatherCode).toBe(73); // id 601 -> 73
  });

  it("groups days by the local date at the location, not the UTC date", async () => {
    // Auckland is UTC+13: its 1 November runs 2026-10-31T11:00Z..2026-11-01T10:59Z.
    const entry = (iso: string, temp: number, rain3h = 0) => ({
      dt: Date.parse(iso) / 1000,
      main: { temp, feels_like: temp, humidity: 70, pressure: 1012 },
      wind: { speed: 4, deg: 180 },
      clouds: { all: 60 },
      weather: [{ id: 803 }],
      pop: 0.2,
      rain: { "3h": rain3h },
      dt_txt: iso.slice(0, 19).replace("T", " "),
    });
    mockFetch.mockResolvedValueOnce(
      mockOk({
        list: [
          entry("2026-10-31T09:00:00Z", 25, 5), // 22:00 local on 31 October
          entry("2026-10-31T12:00:00Z", 9, 1), // 01:00 local on 1 November
          entry("2026-10-31T18:00:00Z", 6),
          entry("2026-11-01T00:00:00Z", 17),
          entry("2026-11-01T09:00:00Z", 12, 2), // 22:00 local
          entry("2026-11-01T12:00:00Z", 3, 7), // 01:00 local on 2 November
        ],
      }),
    );

    const daily = await getProvider().getDailyForecast([174.7633, -36.8485], 7);

    expect(daily.points.map((p) => [p.date, p.timeZone])).toEqual([
      ["2026-10-31", "Pacific/Auckland"],
      ["2026-11-01", "Pacific/Auckland"],
      ["2026-11-02", "Pacific/Auckland"],
    ]);
    const day = daily.points[1];
    expect(day?.temperatureMin).toBe(6);
    expect(day?.temperatureMax).toBe(17);
    expect(day?.precipitationSum).toBeCloseTo(3, 5);
  });
});

it("spends the key's daily budget and sends nothing once it is used up", async () => {
  let allowed = true;
  const admitSharedRequest = vi.fn(async () =>
    allowed ? { allowed } : { allowed, reason: "quota", retryAfterMs: 60_000 },
  );
  const get = vi.fn(async () => currentResponse());
  const ctx = {
    ...createMockIntegrationContext({
      config: { apiKey: "test-owm-key" },
      http: { ...fakeHttpClient({}), get: get as never },
    }),
    upstreamRuntime: { admitSharedRequest } as never,
  };
  setup(ctx);
  const provider = ctx.registered.weather[0];

  await expect(provider?.getCurrentWeather(COORDS)).resolves.toMatchObject({
    source: "openweathermap",
  });
  allowed = false;
  await expect(provider?.getCurrentWeather(COORDS)).rejects.toMatchObject({ status: 429 });
  expect(admitSharedRequest).toHaveBeenCalledTimes(2);
  expect(get).toHaveBeenCalledOnce();
});
