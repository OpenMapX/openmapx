import {
  type DailyForecastPoint,
  type HourlyForecastPoint,
  type LngLat,
  USER_AGENT,
  type WeatherForecastResponse,
  type WeatherOptions,
  type WeatherResponse,
} from "@openmapx/core";
import {
  type HttpClient,
  type IntegrationContext,
  ProviderDeclinedError,
} from "@openmapx/integration-framework";
import {
  DEFAULT_FETCH_TIMEOUT_MS,
  forecastTimeZone,
  groupByLocalDay,
  round4,
  type WeatherProvider,
} from "@openmapx/provider-kit/weather";

const BASE = "https://api.openweathermap.org/data/2.5";

/** Map OWM weather condition IDs to WMO codes (approximation). */
export function owmIdToWmo(id: number | null | undefined): number {
  if (id == null) throw new Error("No OpenWeatherMap condition");
  if (id >= 200 && id < 300) return id >= 230 ? 95 : 96;
  if (id >= 300 && id < 400) return id <= 311 ? 51 : 55;
  if (id >= 500 && id < 600) {
    if (id === 500) return 61;
    if (id === 501) return 63;
    if (id === 502 || id === 503) return 65;
    if (id === 511) return 66;
    if (id >= 520) return 80;
    return 61;
  }
  if (id >= 600 && id < 700) {
    if (id === 600) return 71;
    if (id === 601) return 73;
    if (id === 602) return 75;
    if (id >= 611) return 85;
    return 71;
  }
  if (id >= 700 && id < 800) return 45;
  if (id === 800) return 0;
  if (id === 801) return 1;
  if (id === 802) return 2;
  if (id === 803 || id === 804) return 3;
  throw new Error("Unknown OpenWeatherMap condition");
}

// 2.5 Current Weather response

interface OWM25Current {
  dt: number;
  main: {
    temp?: number | null;
    feels_like?: number | null;
    humidity?: number | null;
    pressure?: number | null;
  };
  wind?: { speed?: number | null; deg?: number | null; gust?: number | null } | null;
  clouds?: { all?: number | null } | null;
  weather: { id?: number | null; icon?: string | null }[];
  rain?: { "1h"?: number | null } | null;
  snow?: { "1h"?: number | null } | null;
  sys?: { sunrise?: number | null; sunset?: number | null } | null;
}

// 2.5 Forecast response

interface OWM25ForecastEntry {
  dt: number;
  main: {
    temp?: number | null;
    feels_like?: number | null;
    humidity?: number | null;
    pressure?: number | null;
  };
  wind?: { speed?: number | null; deg?: number | null; gust?: number | null } | null;
  clouds?: { all?: number | null } | null;
  weather: { id?: number | null }[];
  pop?: number | null;
  rain?: { "3h"?: number | null } | null;
  snow?: { "3h"?: number | null } | null;
  dt_txt: string;
}

interface OWM25ForecastResponse {
  list: OWM25ForecastEntry[];
}

function toIso(unix: number): string {
  return new Date(unix * 1000).toISOString();
}

/** Current precipitation is documented "where available"; retain its absence. */
function precipitationAmount(
  rain: number | null | undefined,
  snow: number | null | undefined,
): number | undefined {
  if (rain == null) return snow ?? undefined;
  return snow == null ? rain : rain + snow;
}

/** forecast5 documents absent rain/snow as no such phenomenon in the period. */
function forecastPrecipitation(entry: OWM25ForecastEntry): number {
  // https://openweathermap.org/forecast5 ("only really measured or calculated data").
  return precipitationAmount(entry.rain?.["3h"], entry.snow?.["3h"]) ?? 0;
}

function forecastCondition(entry: OWM25ForecastEntry): number | undefined {
  try {
    return owmIdToWmo(entry.weather[0]?.id);
  } catch {
    return undefined;
  }
}

/** The key travels as the `appid` query parameter, as OpenWeatherMap requires. */
function owmGet<T>(
  http: HttpClient,
  path: string,
  params: Record<string, string | number>,
): Promise<T> {
  return http.get<T>(`${BASE}${path}`, {
    params,
    headers: { "User-Agent": USER_AGENT },
    timeoutMs: DEFAULT_FETCH_TIMEOUT_MS,
  });
}

export function setup(ctx: IntegrationContext): void {
  const apiKey = ctx.config.apiKey as string | undefined;
  if (!apiKey) return;

  const provider: WeatherProvider = {
    id: "openweathermap",
    priority: 5,

    async getCurrentWeather(coords: LngLat, options?: WeatherOptions): Promise<WeatherResponse> {
      const units = options?.units === "imperial" ? "imperial" : "metric";
      const lang = options?.lang ?? "en";
      const data = await owmGet<OWM25Current>(ctx.http, "/weather", {
        lat: round4(coords[1]),
        lon: round4(coords[0]),
        appid: apiKey,
        units,
        lang,
      });
      const precip = precipitationAmount(data.rain?.["1h"], data.snow?.["1h"]);
      if (data.main.temp == null || !Number.isFinite(data.main.temp))
        throw new Error("No OpenWeatherMap temperature");
      const wmoCode = owmIdToWmo(data.weather[0]?.id);
      const icon = data.weather[0]?.icon;
      const isDay =
        data.sys?.sunrise != null &&
        data.sys.sunrise > 0 &&
        data.sys.sunset != null &&
        data.sys.sunset > 0
          ? data.dt >= data.sys.sunrise && data.dt < data.sys.sunset
          : icon?.endsWith("d")
            ? true
            : icon?.endsWith("n")
              ? false
              : undefined;

      // 2.5 returns m/s for metric, mph for imperial
      const windMultiplier = units === "metric" ? 3.6 : 1;

      return {
        location: coords,
        current: {
          temperature: data.main.temp,
          ...(data.main.feels_like == null ? {} : { feelsLike: data.main.feels_like }),
          ...(data.main.humidity == null ? {} : { humidity: data.main.humidity }),
          ...(data.main.pressure == null ? {} : { pressure: data.main.pressure }),
          ...(data.wind?.speed == null ? {} : { windSpeed: data.wind.speed * windMultiplier }),
          ...(data.wind?.deg == null ? {} : { windDirection: data.wind.deg }),
          ...(data.wind?.gust == null ? {} : { windGusts: data.wind.gust * windMultiplier }),
          ...(precip == null ? {} : { precipitation: precip }),
          ...(data.clouds?.all == null ? {} : { cloudCover: data.clouds.all }),
          weatherCode: wmoCode,
          ...(isDay === undefined ? {} : { isDay }),
          time: toIso(data.dt),
        },
        source: "openweathermap",
      };
    },

    async getHourlyForecast(
      coords: LngLat,
      hours: number,
      options?: WeatherOptions,
    ): Promise<WeatherForecastResponse<HourlyForecastPoint>> {
      const units = options?.units === "imperial" ? "imperial" : "metric";
      // 2.5 forecast returns 3-hour steps, max 40 entries (5 days)
      const cnt = Math.min(Math.ceil(hours / 3), 40);
      const data = await owmGet<OWM25ForecastResponse>(ctx.http, "/forecast", {
        lat: round4(coords[1]),
        lon: round4(coords[0]),
        appid: apiKey,
        units,
        cnt,
      });
      const windMul = units === "metric" ? 3.6 : 1;

      const points = data.list.flatMap((e) => {
        const weatherCode = forecastCondition(e);
        if (
          e.main.temp == null ||
          !Number.isFinite(e.main.temp) ||
          weatherCode === undefined ||
          !Number.isFinite(e.dt)
        )
          return [];
        return [
          {
            time: toIso(e.dt),
            temperature: e.main.temp,
            weatherCode,
            ...(e.pop == null ? {} : { precipitationProbability: Math.round(e.pop * 100) }),
            precipitation: forecastPrecipitation(e),
            ...(e.wind?.speed == null ? {} : { windSpeed: e.wind.speed * windMul }),
            ...(e.wind?.deg == null ? {} : { windDirection: e.wind.deg }),
            ...(e.clouds?.all == null ? {} : { cloudCover: e.clouds.all }),
            ...(e.main.pressure == null ? {} : { pressure: e.main.pressure }),
          },
        ];
      });
      if (!points.length) throw new ProviderDeclinedError("no-data");
      return { source: "openweathermap", points };
    },

    async getDailyForecast(
      coords: LngLat,
      days: number,
      options?: WeatherOptions,
    ): Promise<WeatherForecastResponse<DailyForecastPoint>> {
      const units = options?.units === "imperial" ? "imperial" : "metric";
      // Fetch full 5-day forecast and aggregate into daily summaries
      const data = await owmGet<OWM25ForecastResponse>(ctx.http, "/forecast", {
        lat: round4(coords[1]),
        lon: round4(coords[0]),
        appid: apiKey,
        units,
        cnt: 40,
      });
      const windMul = units === "metric" ? 3.6 : 1;

      // OWM's 3-hour steps are UTC instants; days are the location's calendar days.
      const timeZone = forecastTimeZone(coords);
      const result: DailyForecastPoint[] = [];
      for (const { date, records: entries } of groupByLocalDay(
        data.list,
        (e) => e.dt * 1000,
        timeZone,
      )) {
        if (result.length >= days) break;
        if (
          entries.some(
            (e) =>
              e.main.temp == null ||
              !Number.isFinite(e.main.temp) ||
              forecastCondition(e) === undefined,
          )
        )
          continue;
        let tMin = Infinity;
        let tMax = -Infinity;
        let precipSum = 0;
        let windMax = Number.NEGATIVE_INFINITY;
        let hasWind = true;
        let dominantCode = entries[0]?.weather[0]?.id;
        let maxPop = Number.NEGATIVE_INFINITY;

        for (const e of entries) {
          if (e.main.temp == null) continue;
          if (e.main.temp < tMin) tMin = e.main.temp;
          if (e.main.temp > tMax) tMax = e.main.temp;
          precipSum += forecastPrecipitation(e);
          if (e.wind?.speed == null) hasWind = false;
          else if (e.wind.speed * windMul > windMax) windMax = e.wind.speed * windMul;
          if (e.pop != null && e.pop > maxPop) {
            maxPop = e.pop;
            dominantCode = e.weather[0]?.id;
          }
        }

        result.push({
          date,
          timeZone,
          weatherCode: owmIdToWmo(dominantCode),
          temperatureMax: tMax,
          temperatureMin: tMin,
          precipitationSum: precipSum,
          ...(hasWind ? { windSpeedMax: windMax } : {}),
        });
      }

      if (!result.length) throw new ProviderDeclinedError("no-data");
      return { source: "openweathermap", points: result };
    },
  };

  ctx.registerWeatherProvider(provider);
}
