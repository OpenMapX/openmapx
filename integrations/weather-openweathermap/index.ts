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
  openWeatherMapDailyBudget,
  sharedAdmissionOf,
  spendDailyBudget,
} from "@openmapx/integration-framework/provider-daily-budget";
import {
  DEFAULT_FETCH_TIMEOUT_MS,
  forecastTimeZone,
  groupByLocalDay,
  round4,
  type WeatherProvider,
} from "@openmapx/provider-kit/weather";

const BASE = "https://api.openweathermap.org/data/2.5";

// https://openweathermap.org/weather-conditions
// The ID ranges group phenomena, not their intensity. Thunderstorm IDs do
// not indicate hail. Keep ash, squalls and tornadoes as unrecognised source
// codes so the host shows Unknown without discarding the other readings.
const CONDITION_CODES: Readonly<Record<number, number>> = {
  200: 95,
  201: 95,
  202: 95,
  210: 95,
  211: 95,
  212: 97,
  221: 95,
  230: 95,
  231: 95,
  232: 95,
  300: 51,
  301: 53,
  302: 55,
  310: 51,
  311: 53,
  312: 55,
  313: 53,
  314: 55,
  321: 53,
  500: 61,
  501: 63,
  502: 65,
  503: 65,
  504: 65,
  511: 66,
  520: 80,
  521: 81,
  522: 82,
  531: 81,
  600: 71,
  601: 73,
  602: 75,
  611: 69,
  612: 83,
  613: 84,
  615: 68,
  616: 69,
  620: 85,
  621: 85,
  622: 86,
  701: 10,
  711: 4,
  721: 5,
  731: 6,
  741: 45,
  751: 6,
  761: 6,
  762: 762,
  771: 771,
  781: 781,
  800: 0,
  801: 1,
  802: 2,
  803: 3,
  804: 3,
};

export function owmIdToWmo(id: number | null | undefined): number {
  if (id == null) throw new Error("No OpenWeatherMap condition");
  const code = CONDITION_CODES[id];
  if (!Number.isInteger(id) || code === undefined)
    throw new Error("Unknown OpenWeatherMap condition");
  return code;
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

// Break probability ties by severity, keeping the first of equally severe steps.
// WMO numbers group phenomena, so a light shower (80) can rank below heavy rain (65).
const DAILY_SEVERITY = [
  [0],
  [1],
  [2],
  [3],
  [5, 10], // haze and mist
  [4, 6, 45], // smoke, dust and fog
  [51],
  [53],
  [55],
  [61, 68, 71, 80, 83, 85], // light precipitation
  [63, 69, 73, 81, 84], // moderate
  [65, 75, 82, 86], // heavy
  [66], // freezing rain
  [762, 771, 781], // retain unknown ash, squalls and tornadoes over fair weather
  [95],
  [97],
];

function dailyCondition(entries: readonly OWM25ForecastEntry[]): number | undefined {
  let best: { code: number; probability: number; severity: number; count: number } | undefined;
  const dryCounts = new Map<number, number>();
  for (const entry of entries) {
    const code = forecastCondition(entry);
    if (code === undefined) return undefined;
    const probability = entry.pop ?? Number.NEGATIVE_INFINITY;
    if (best && probability < best.probability) continue;
    if (best && probability > best.probability) dryCounts.clear();
    const severity = DAILY_SEVERITY.findIndex((group) => group.includes(code));
    // Among intervals tied for highest probability, describe the prevailing
    // sky. Keep hazards and precipitation ahead of sky conditions.
    const dry = code <= 45;
    const count = dry ? (dryCounts.get(code) ?? 0) + 1 : Infinity;
    if (dry) dryCounts.set(code, count);
    if (
      !best ||
      probability > best.probability ||
      count > best.count ||
      (count === best.count && severity > best.severity)
    ) {
      best = { code, probability, severity, count };
    }
  }
  return best?.code;
}

/** The key travels as the `appid` query parameter, as OpenWeatherMap requires. */
type OwmGet = <T>(path: string, params: Record<string, string | number>) => Promise<T>;

function createOwmGet(http: HttpClient, spend: () => Promise<void>): OwmGet {
  return async <T>(path: string, params: Record<string, string | number>) => {
    await spend();
    return http.get<T>(`${BASE}${path}`, {
      params,
      headers: { "User-Agent": USER_AGENT },
      timeoutMs: DEFAULT_FETCH_TIMEOUT_MS,
    });
  };
}

export function setup(ctx: IntegrationContext): void {
  const apiKey = ctx.config.apiKey as string | undefined;
  if (!apiKey) return;
  const budget = openWeatherMapDailyBudget(sharedAdmissionOf(ctx.upstreamRuntime), apiKey);
  const owmGet = createOwmGet(ctx.http, () => spendDailyBudget(budget, "OpenWeatherMap", ctx.log));

  const provider: WeatherProvider = {
    id: "openweathermap",
    priority: 5,

    async getCurrentWeather(coords: LngLat, options?: WeatherOptions): Promise<WeatherResponse> {
      const units = options?.units === "imperial" ? "imperial" : "metric";
      const lang = options?.lang ?? "en";
      const data = await owmGet<OWM25Current>("/weather", {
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
      const data = await owmGet<OWM25ForecastResponse>("/forecast", {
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
      const data = await owmGet<OWM25ForecastResponse>("/forecast", {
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
        const weatherCode = dailyCondition(entries);
        if (
          weatherCode === undefined ||
          entries.some((e) => e.main.temp == null || !Number.isFinite(e.main.temp))
        )
          continue;
        let tMin = Infinity;
        let tMax = -Infinity;
        let precipSum = 0;
        let windMax = Number.NEGATIVE_INFINITY;
        let hasWind = true;

        for (const e of entries) {
          if (e.main.temp == null) continue;
          if (e.main.temp < tMin) tMin = e.main.temp;
          if (e.main.temp > tMax) tMax = e.main.temp;
          precipSum += forecastPrecipitation(e);
          if (e.wind?.speed == null) hasWind = false;
          else if (e.wind.speed * windMul > windMax) windMax = e.wind.speed * windMul;
        }

        result.push({
          date,
          timeZone,
          weatherCode,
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
