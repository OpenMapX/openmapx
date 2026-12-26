import type {
  DailyForecastPoint,
  HourlyForecastPoint,
  LngLat,
  WeatherForecastResponse,
  WeatherOptions,
  WeatherResponse,
} from "@openmapx/core";
import { FetchJsonHttpError, localDateInZone } from "@openmapx/core";
import { type IntegrationContext, ProviderDeclinedError } from "@openmapx/integration-framework";
import {
  fetchJsonWithTimeout,
  forecastTimeZone,
  groupByLocalDay,
  round4,
  type WeatherProvider,
} from "@openmapx/provider-kit/weather";

const BASE_URL = "https://api.brightsky.dev";
const HOUR_MS = 60 * 60 * 1000;

type Intensity = "slight" | "moderate" | "heavy";

/**
 * WMO codes for the precipitation types in Bright Sky's `condition` and `icon`
 * vocabularies (https://api.brightsky.dev/openapi.json), graded by intensity.
 */
const PRECIPITATION_TO_WMO: Record<string, Record<Intensity, number>> = {
  rain: { slight: 61, moderate: 63, heavy: 65 },
  snow: { slight: 71, moderate: 73, heavy: 75 },
  sleet: { slight: 68, moderate: 69, heavy: 69 },
  hail: { slight: 89, moderate: 90, heavy: 90 },
};

const SKY_ICON_TO_WMO: Record<string, number> = {
  "clear-day": 0,
  "clear-night": 0,
  "partly-cloudy-day": 2,
  "partly-cloudy-night": 2,
  cloudy: 3,
};

/**
 * Grades a rate on the WMO rain-intensity bands (mm/h). An unknown amount gets
 * the slight code: it is the weakest claim the stated precipitation type allows.
 */
function intensity(rateMmPerHour: number | null): Intensity {
  if (rateMmPerHour == null || rateMmPerHour < 2.5) return "slight";
  return rateMmPerHour < 7.6 ? "moderate" : "heavy";
}

function cloudCoverToWmo(cloudCover: number | null): number | undefined {
  if (cloudCover == null) return undefined;
  if (cloudCover < 25) return 0;
  if (cloudCover < 75) return 2;
  return 3;
}

interface BrightSkyConditions {
  condition?: string | null;
  icon: string | null;
  cloud_cover: number | null;
}

/**
 * Bright Sky's `icon` shows precipitation only above 0.5 mm and otherwise
 * prefers `wind` to the sky state, so the stated `condition` decides the
 * precipitation type and the measured cloud cover stands in for a `wind` icon.
 */
export function brightSkyWeatherCode(
  record: BrightSkyConditions,
  precipitationRateMmPerHour: number | null,
): number | undefined {
  const stated =
    record.condition && record.condition !== "dry" ? record.condition : (record.icon ?? "");
  if (stated === "fog") return 45;
  if (stated === "thunderstorm") return 95;
  const precipitation = PRECIPITATION_TO_WMO[stated];
  if (precipitation) return precipitation[intensity(precipitationRateMmPerHour)];
  return SKY_ICON_TO_WMO[stated] ?? cloudCoverToWmo(record.cloud_cover);
}

function iconIsDay(icon: string | null): boolean | undefined {
  if (icon?.endsWith("-day")) return true;
  if (icon?.endsWith("-night")) return false;
  return undefined;
}

interface BrightSkyCurrent {
  timestamp: string;
  cloud_cover: number | null;
  condition?: string | null;
  icon: string | null;
  precipitation_10: number | null;
  precipitation_60?: number | null;
  pressure_msl: number | null;
  relative_humidity: number | null;
  temperature: number | null;
  wind_direction_10: number | null;
  wind_gust_speed_10: number | null;
  wind_speed_10: number | null;
}

interface BrightSkyHourly {
  timestamp: string;
  cloud_cover: number | null;
  condition?: string | null;
  icon: string | null;
  precipitation: number | null;
  precipitation_probability: number | null;
  pressure_msl: number | null;
  relative_humidity: number | null;
  temperature: number | null;
  wind_direction: number | null;
  wind_gust_speed?: number | null;
  wind_speed: number | null;
}

function fetchBrightSky<T>(url: string): Promise<T> {
  return fetchJsonWithTimeout<T>(url, { label: "Bright Sky" });
}

/**
 * The observed weather near a place. Bright Sky answers 404 without a station
 * that reported in the last hours, as it does everywhere outside Germany.
 */
async function fetchObserved(lat: number, lon: number): Promise<BrightSkyCurrent | undefined> {
  try {
    const { weather } = await fetchBrightSky<{ weather?: BrightSkyCurrent }>(
      `${BASE_URL}/current_weather?lat=${lat}&lon=${lon}`,
    );
    return weather?.temperature == null ? undefined : weather;
  } catch (error) {
    if (error instanceof FetchJsonHttpError && error.status === 404) return undefined;
    throw error;
  }
}

/** The forecast for the hour nearest to now, in the shape of an observation. DWD forecasts worldwide. */
async function fetchForecastNow(lat: number, lon: number): Promise<BrightSkyCurrent | undefined> {
  const hour = `${new Date(Date.now() + HOUR_MS / 2).toISOString().slice(0, 13)}:00Z`;
  const { weather } = await fetchBrightSky<{ weather?: BrightSkyHourly[] }>(
    `${BASE_URL}/weather?lat=${lat}&lon=${lon}&date=${hour}&last_date=${hour}`,
  );
  const h = weather?.[0];
  return (
    h && {
      ...h,
      precipitation_10: null,
      precipitation_60: h.precipitation,
      wind_direction_10: h.wind_direction,
      wind_gust_speed_10: h.wind_gust_speed ?? null,
      wind_speed_10: h.wind_speed,
    }
  );
}

const brightSkyProvider: WeatherProvider = {
  id: "bright-sky",
  priority: 3,
  // Bright Sky documents that it changes DWD's data: `icon` and `condition`
  // are "calculated from different fields in the raw data as a best effort",
  // `/current_weather` compiles SYNOP observations, and gaps are filled from
  // fallback stations (https://brightsky.dev/docs/).
  changesSourceData: true,

  async getCurrentWeather(coords: LngLat, options?: WeatherOptions): Promise<WeatherResponse> {
    const lat = round4(coords[1]);
    const lon = round4(coords[0]);
    const w = (await fetchObserved(lat, lon)) ?? (await fetchForecastNow(lat, lon));
    if (w?.temperature == null) throw new Error("No Bright Sky data");
    const weatherCode = brightSkyWeatherCode(
      w,
      w.precipitation_10 == null ? (w.precipitation_60 ?? null) : w.precipitation_10 * 6,
    );
    if (weatherCode === undefined) throw new Error("No Bright Sky condition or cloud cover");
    const isDay = iconIsDay(w.icon);

    const isImperial = options?.units === "imperial";
    const temperature = w.temperature;
    // Bright Sky reports wind in km/h.
    const speed = (kmh: number | null) =>
      kmh == null ? undefined : isImperial ? kmh / 1.609 : kmh;

    return {
      location: coords,
      current: {
        temperature: isImperial ? (temperature * 9) / 5 + 32 : temperature,
        ...(w.relative_humidity == null ? {} : { humidity: w.relative_humidity }),
        ...(w.pressure_msl == null ? {} : { pressure: w.pressure_msl }),
        ...(w.wind_speed_10 == null ? {} : { windSpeed: speed(w.wind_speed_10) }),
        ...(w.wind_direction_10 == null ? {} : { windDirection: w.wind_direction_10 }),
        ...(w.wind_gust_speed_10 == null ? {} : { windGusts: speed(w.wind_gust_speed_10) }),
        ...(w.precipitation_10 == null ? {} : { precipitation: w.precipitation_10 }),
        ...(w.cloud_cover == null ? {} : { cloudCover: w.cloud_cover }),
        weatherCode,
        ...(isDay === undefined ? {} : { isDay }),
        time: w.timestamp,
      },
      source: "bright-sky",
    };
  },

  async getHourlyForecast(
    coords: LngLat,
    hours: number,
    options?: WeatherOptions,
  ): Promise<WeatherForecastResponse<HourlyForecastPoint>> {
    const lat = round4(coords[1]);
    const lon = round4(coords[0]);
    const fullHour = (time: number) => `${new Date(time).toISOString().slice(0, 13)}:00Z`;
    const now = Date.now();
    const first = fullHour(now);
    const last = fullHour(now + (hours - 1) * HOUR_MS);

    const data = await fetchBrightSky<{ weather: BrightSkyHourly[] }>(
      `${BASE_URL}/weather?lat=${lat}&lon=${lon}&date=${first}&last_date=${last}`,
    );

    if (!data.weather?.length) throw new ProviderDeclinedError("no-data");

    const isImperial = options?.units === "imperial";

    const points = data.weather.slice(0, hours).flatMap((h) => {
      const weatherCode = brightSkyWeatherCode(h, h.precipitation);
      if (
        h.temperature == null ||
        !Number.isFinite(h.temperature) ||
        weatherCode === undefined ||
        !Number.isFinite(Date.parse(h.timestamp))
      )
        return [];
      return [
        {
          time: h.timestamp,
          temperature: isImperial ? (h.temperature * 9) / 5 + 32 : h.temperature,
          weatherCode,
          ...(h.precipitation_probability == null
            ? {}
            : { precipitationProbability: h.precipitation_probability }),
          ...(h.precipitation == null ? {} : { precipitation: h.precipitation }),
          ...(h.wind_speed == null
            ? {}
            : { windSpeed: isImperial ? h.wind_speed / 1.609 : h.wind_speed }),
          ...(h.wind_direction == null ? {} : { windDirection: h.wind_direction }),
          ...(h.cloud_cover == null ? {} : { cloudCover: h.cloud_cover }),
          ...(h.pressure_msl == null ? {} : { pressure: h.pressure_msl }),
        },
      ];
    });
    if (!points.length) throw new ProviderDeclinedError("no-data");
    return { source: "bright-sky", points };
  },

  async getDailyForecast(
    coords: LngLat,
    days: number,
    options?: WeatherOptions,
  ): Promise<WeatherForecastResponse<DailyForecastPoint>> {
    const lat = round4(coords[1]);
    const lon = round4(coords[0]);
    const timeZone = forecastTimeZone(coords);
    const now = new Date();
    const end = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);

    // With `tz`, Bright Sky reads `date`/`last_date` as local dates and returns
    // timestamps with the zone's offset, so the window covers whole local days.
    const data = await fetchBrightSky<{ weather: BrightSkyHourly[] }>(
      `${BASE_URL}/weather?lat=${lat}&lon=${lon}&date=${localDateInZone(now, timeZone)}` +
        `&last_date=${localDateInZone(end, timeZone)}&tz=${encodeURIComponent(timeZone)}`,
    );

    if (!data.weather?.length) throw new ProviderDeclinedError("no-data");

    const isImperial = options?.units === "imperial";
    const convertTemp = (c: number) => (isImperial ? (c * 9) / 5 + 32 : c);

    const results: DailyForecastPoint[] = [];
    for (const { date, records, noon } of groupByLocalDay(
      data.weather,
      (h) => h.timestamp,
      timeZone,
    )) {
      if (results.length >= days) break;
      if (records.some((h) => h.temperature == null || !Number.isFinite(h.temperature))) continue;
      const weatherCode = brightSkyWeatherCode(noon, noon.precipitation);
      if (weatherCode === undefined) continue;

      let minTemp = Number.POSITIVE_INFINITY;
      let maxTemp = Number.NEGATIVE_INFINITY;
      let precipSum = 0;
      let maxWind = Number.NEGATIVE_INFINITY;
      let hasPrecipitation = true;
      let hasWind = true;

      for (const h of records) {
        if (h.temperature == null) continue;
        const temp = h.temperature;
        if (temp < minTemp) minTemp = temp;
        if (temp > maxTemp) maxTemp = temp;
        if (h.precipitation == null) hasPrecipitation = false;
        else precipSum += h.precipitation;
        if (h.wind_speed == null) hasWind = false;
        else if (h.wind_speed > maxWind) maxWind = h.wind_speed;
      }

      results.push({
        date,
        timeZone,
        weatherCode,
        temperatureMax: convertTemp(maxTemp),
        temperatureMin: convertTemp(minTemp),
        ...(hasPrecipitation ? { precipitationSum: precipSum } : {}),
        ...(hasWind ? { windSpeedMax: isImperial ? maxWind / 1.609 : maxWind } : {}),
      });
    }

    if (!results.length) throw new ProviderDeclinedError("no-data");
    return { source: "bright-sky", points: results };
  },
};

export function setup(ctx: IntegrationContext): void {
  ctx.registerWeatherProvider(brightSkyProvider);
}
