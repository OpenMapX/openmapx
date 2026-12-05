import type {
  DailyForecastPoint,
  HourlyForecastPoint,
  LngLat,
  WeatherForecastResponse,
  WeatherOptions,
  WeatherResponse,
} from "@openmapx/core";
import { type IntegrationContext, ProviderDeclinedError } from "@openmapx/integration-framework";
import {
  fetchJsonWithTimeout,
  forecastTimeZone,
  groupByLocalDay,
  round4,
  type WeatherProvider,
} from "@openmapx/provider-kit/weather";

const BASE_URL = "https://api.met.no/weatherapi/locationforecast/2.0/compact";

/**
 * Every symbol in MET Norway's legend
 * (https://github.com/metno/weathericons/blob/main/weather/legend.csv), keyed
 * without its `_day`/`_night`/`_polartwilight` variant suffix. Normal-strength
 * snow showers and thunder take the lighter WMO code because WMO's next step
 * up is described as heavy. The legend's misspelt "lightssleet…" and
 * "lightssnow…" IDs are what the API emits; the corrected spellings are kept
 * in case MET fixes them.
 */
export const SYMBOL_TO_WMO: Readonly<Record<string, number>> = {
  clearsky: 0,
  fair: 1,
  partlycloudy: 2,
  cloudy: 3,
  fog: 45,
  lightrain: 61,
  rain: 63,
  heavyrain: 65,
  lightsleet: 68,
  sleet: 69,
  heavysleet: 69,
  lightsnow: 71,
  snow: 73,
  heavysnow: 75,
  lightrainshowers: 80,
  rainshowers: 81,
  heavyrainshowers: 82,
  lightsleetshowers: 83,
  sleetshowers: 84,
  heavysleetshowers: 84,
  lightsnowshowers: 85,
  snowshowers: 85,
  heavysnowshowers: 86,
  lightrainandthunder: 95,
  rainandthunder: 95,
  heavyrainandthunder: 97,
  lightsleetandthunder: 95,
  sleetandthunder: 95,
  heavysleetandthunder: 97,
  lightsnowandthunder: 95,
  snowandthunder: 95,
  heavysnowandthunder: 97,
  lightrainshowersandthunder: 95,
  rainshowersandthunder: 95,
  heavyrainshowersandthunder: 97,
  lightssleetshowersandthunder: 95,
  lightsleetshowersandthunder: 95,
  sleetshowersandthunder: 95,
  heavysleetshowersandthunder: 97,
  lightssnowshowersandthunder: 95,
  lightsnowshowersandthunder: 95,
  snowshowersandthunder: 95,
  heavysnowshowersandthunder: 97,
};

interface MetInstantDetails {
  air_temperature?: number | null;
  air_pressure_at_sea_level?: number | null;
  cloud_area_fraction?: number | null;
  relative_humidity?: number | null;
  wind_from_direction?: number | null;
  wind_speed?: number | null;
  wind_speed_of_gust?: number | null;
}

interface MetPeriodDetails {
  precipitation_amount?: number | null;
  precipitation_amount_max?: number | null;
  precipitation_amount_min?: number | null;
  probability_of_precipitation?: number | null;
  air_temperature_max?: number | null;
  air_temperature_min?: number | null;
}

interface MetTimeseriesEntry {
  time: string;
  data: {
    instant: { details: MetInstantDetails };
    next_1_hours?: { summary: { symbol_code: string }; details: MetPeriodDetails };
    next_6_hours?: { summary: { symbol_code: string }; details: MetPeriodDetails };
  };
}

interface MetResponse {
  properties: {
    meta: { updated_at: string };
    timeseries: MetTimeseriesEntry[];
  };
}

const VARIANT_SUFFIX = /_(day|night|polartwilight)$/;

/** Polar twilight means the sun is below the horizon, so it reads as night. */
export function parseMetSymbol(symbolCode: string): { wmo: number | undefined; isDay?: boolean } {
  const variant = VARIANT_SUFFIX.exec(symbolCode);
  const base = variant ? symbolCode.slice(0, variant.index) : symbolCode;
  return {
    wmo: Object.hasOwn(SYMBOL_TO_WMO, base) ? SYMBOL_TO_WMO[base] : undefined,
    ...(variant ? { isDay: variant[1] === "day" } : {}),
  };
}

function cloudCoverToWmo(cloudCover: number | null | undefined): number | undefined {
  if (cloudCover == null) return undefined;
  if (cloudCover < 25) return 0;
  if (cloudCover < 75) return 2;
  return 3;
}

/**
 * An entry's symbol for its own next period. Without a known symbol, the
 * forecast cloud cover is classified rather than guessing a condition.
 */
function entryConditions(entry: MetTimeseriesEntry): { wmo: number | undefined; isDay?: boolean } {
  const symbol =
    entry.data.next_1_hours?.summary.symbol_code ?? entry.data.next_6_hours?.summary.symbol_code;
  const parsed = symbol ? parseMetSymbol(symbol) : { wmo: undefined };
  return {
    wmo: parsed.wmo ?? cloudCoverToWmo(entry.data.instant.details.cloud_area_fraction),
    ...(parsed.isDay === undefined ? {} : { isDay: parsed.isDay }),
  };
}

const HOUR_MS = 60 * 60 * 1000;

/**
 * The precipitation each entry contributes to a sum without double counting.
 * Hourly steps also carry overlapping `next_6_hours` totals, so an entry counts
 * its `next_1_hours` amount, or its `next_6_hours` amount only when it has no
 * hourly period (the later 6-hourly steps); a period starting inside one
 * already counted is skipped.
 */
function countedPrecipitation(
  timeseries: MetTimeseriesEntry[],
): Map<MetTimeseriesEntry, number | null | undefined> {
  const counted = new Map<MetTimeseriesEntry, number | null | undefined>();
  let coveredUntil = Number.NEGATIVE_INFINITY;
  for (const entry of timeseries) {
    const start = Date.parse(entry.time);
    if (start < coveredUntil) continue;
    if (entry.data.next_1_hours) {
      counted.set(entry, entry.data.next_1_hours.details.precipitation_amount);
      coveredUntil = start + HOUR_MS;
    } else if (entry.data.next_6_hours) {
      counted.set(entry, entry.data.next_6_hours.details.precipitation_amount);
      coveredUntil = start + 6 * HOUR_MS;
    }
  }
  return counted;
}

function fetchCompact(coords: LngLat): Promise<MetResponse> {
  const url = `${BASE_URL}?lat=${round4(coords[1])}&lon=${round4(coords[0])}`;
  return fetchJsonWithTimeout<MetResponse>(url, { label: "MET Norway" });
}

const metNorwayProvider: WeatherProvider = {
  id: "met-norway",
  priority: 8,

  async getCurrentWeather(coords: LngLat, options?: WeatherOptions): Promise<WeatherResponse> {
    const data = await fetchCompact(coords);
    const entry = data.properties.timeseries[0];
    if (!entry) throw new Error("No timeseries data from MET Norway");

    const d = entry.data.instant.details;
    if (d.air_temperature == null || !Number.isFinite(d.air_temperature))
      throw new Error("No MET Norway temperature");
    const { wmo, isDay } = entryConditions(entry);
    if (wmo === undefined) throw new Error("No MET Norway condition or cloud cover");

    const isImperial = options?.units === "imperial";
    const windMultiplier = isImperial ? 2.237 : 3.6; // m/s → mph or km/h

    return {
      location: coords,
      current: {
        temperature: isImperial ? (d.air_temperature * 9) / 5 + 32 : d.air_temperature,
        ...(d.relative_humidity == null ? {} : { humidity: d.relative_humidity }),
        ...(d.air_pressure_at_sea_level == null ? {} : { pressure: d.air_pressure_at_sea_level }),
        ...(d.wind_speed == null ? {} : { windSpeed: d.wind_speed * windMultiplier }),
        ...(d.wind_from_direction == null ? {} : { windDirection: d.wind_from_direction }),
        ...(d.wind_speed_of_gust == null
          ? {}
          : { windGusts: d.wind_speed_of_gust * windMultiplier }),
        // A next_6_hours total is not a current amount.
        ...(entry.data.next_1_hours?.details.precipitation_amount == null
          ? {}
          : { precipitation: entry.data.next_1_hours.details.precipitation_amount }),
        ...(d.cloud_area_fraction == null ? {} : { cloudCover: d.cloud_area_fraction }),
        weatherCode: wmo,
        ...(isDay === undefined ? {} : { isDay }),
        time: entry.time,
      },
      source: "met-norway",
    };
  },

  async getHourlyForecast(
    coords: LngLat,
    hours: number,
    options?: WeatherOptions,
  ): Promise<WeatherForecastResponse<HourlyForecastPoint>> {
    const data = await fetchCompact(coords);
    const isImperial = options?.units === "imperial";
    const windMultiplier = isImperial ? 2.237 : 3.6;
    const results: HourlyForecastPoint[] = [];

    for (const entry of data.properties.timeseries) {
      if (!entry.data.next_1_hours) continue;
      if (results.length >= hours) break;

      const d = entry.data.instant.details;
      if (
        d.air_temperature == null ||
        !Number.isFinite(d.air_temperature) ||
        !Number.isFinite(Date.parse(entry.time))
      )
        continue;
      const { wmo } = entryConditions(entry);
      if (wmo === undefined) continue;

      results.push({
        time: entry.time,
        temperature: isImperial ? (d.air_temperature * 9) / 5 + 32 : d.air_temperature,
        weatherCode: wmo,
        ...(entry.data.next_1_hours.details.probability_of_precipitation == null
          ? {}
          : {
              precipitationProbability:
                entry.data.next_1_hours.details.probability_of_precipitation,
            }),
        ...(entry.data.next_1_hours.details.precipitation_amount == null
          ? {}
          : { precipitation: entry.data.next_1_hours.details.precipitation_amount }),
        ...(d.wind_speed == null ? {} : { windSpeed: d.wind_speed * windMultiplier }),
        ...(d.wind_from_direction == null ? {} : { windDirection: d.wind_from_direction }),
        ...(d.cloud_area_fraction == null ? {} : { cloudCover: d.cloud_area_fraction }),
        ...(d.air_pressure_at_sea_level == null ? {} : { pressure: d.air_pressure_at_sea_level }),
      });
    }

    if (!results.length) throw new ProviderDeclinedError("no-data");
    return { source: "met-norway", points: results };
  },

  async getDailyForecast(
    coords: LngLat,
    days: number,
    options?: WeatherOptions,
  ): Promise<WeatherForecastResponse<DailyForecastPoint>> {
    const data = await fetchCompact(coords);
    const isImperial = options?.units === "imperial";
    const windMultiplier = isImperial ? 2.237 : 3.6;

    // MET reports UTC times; days are the location's calendar days. A 6-hour
    // period that runs past local midnight counts towards the day it starts in.
    const timeZone = forecastTimeZone(coords);
    const counted = countedPrecipitation(data.properties.timeseries);

    const results: DailyForecastPoint[] = [];
    for (const { date, records: entries, noon } of groupByLocalDay(
      data.properties.timeseries,
      (entry) => entry.time,
      timeZone,
    )) {
      if (results.length >= days) break;
      if (
        entries.some(
          (entry) =>
            entry.data.instant.details.air_temperature == null ||
            !Number.isFinite(entry.data.instant.details.air_temperature),
        )
      )
        continue;
      const { wmo } = entryConditions(noon);
      if (wmo === undefined) continue;

      let minTemp = Number.POSITIVE_INFINITY;
      let maxTemp = Number.NEGATIVE_INFINITY;
      let precipSum = 0;
      let precipitationPeriods = 0;
      let maxWind = Number.NEGATIVE_INFINITY;
      let hasPrecipitation = true;
      let hasWind = true;

      for (const entry of entries) {
        if (counted.has(entry)) {
          const amount = counted.get(entry);
          if (amount == null) hasPrecipitation = false;
          else {
            precipSum += amount;
            precipitationPeriods++;
          }
        }
        const temp = entry.data.instant.details.air_temperature;
        if (temp == null) continue;
        if (temp < minTemp) minTemp = temp;
        if (temp > maxTemp) maxTemp = temp;
        if (entry.data.instant.details.wind_speed == null) hasWind = false;
        else if (entry.data.instant.details.wind_speed > maxWind) {
          maxWind = entry.data.instant.details.wind_speed;
        }
        if (entry.data.next_6_hours?.details) {
          const d6 = entry.data.next_6_hours.details;
          if (d6.air_temperature_min != null && d6.air_temperature_min < minTemp)
            minTemp = d6.air_temperature_min;
          if (d6.air_temperature_max != null && d6.air_temperature_max > maxTemp)
            maxTemp = d6.air_temperature_max;
        }
      }

      const convertTemp = (c: number) => (isImperial ? (c * 9) / 5 + 32 : c);

      results.push({
        date,
        timeZone,
        weatherCode: wmo,
        temperatureMax: convertTemp(maxTemp),
        temperatureMin: convertTemp(minTemp),
        ...(hasPrecipitation && precipitationPeriods > 0 ? { precipitationSum: precipSum } : {}),
        ...(hasWind ? { windSpeedMax: maxWind * windMultiplier } : {}),
      });
    }

    if (!results.length) throw new ProviderDeclinedError("no-data");
    return { source: "met-norway", points: results };
  },
};

export function setup(ctx: IntegrationContext): void {
  ctx.registerWeatherProvider(metNorwayProvider);
}
