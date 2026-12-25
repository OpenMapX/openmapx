import type {
  DailyForecastPoint,
  HourlyForecastPoint,
  LngLat,
  WeatherForecastResponse,
  WeatherOptions,
  WeatherResponse,
} from "@openmapx/core";
import { type IntegrationContext, ProviderDeclinedError } from "@openmapx/integration-framework";
import { fetchJsonWithTimeout, round4, type WeatherProvider } from "@openmapx/provider-kit/weather";

const BASE = "https://api.open-meteo.com/v1/forecast";

interface OpenMeteoResponse {
  /** IANA zone the times are local to, resolved from `timezone=auto`. */
  timezone?: string;
  utc_offset_seconds?: number;
  current: {
    time: string;
    temperature_2m?: number | null;
    relative_humidity_2m?: number | null;
    apparent_temperature?: number | null;
    is_day?: number | null;
    precipitation?: number | null;
    rain?: number | null;
    showers?: number | null;
    snowfall?: number | null;
    weather_code?: number | null;
    cloud_cover?: number | null;
    pressure_msl?: number | null;
    surface_pressure?: number | null;
    wind_speed_10m?: number | null;
    wind_direction_10m?: number | null;
    wind_gusts_10m?: number | null;
  };
  hourly?: {
    /** Unix seconds: a local time without its offset is ambiguous for the reader. */
    time: number[];
    temperature_2m?: (number | null)[] | null;
    precipitation_probability?: (number | null)[] | null;
    precipitation?: (number | null)[] | null;
    weather_code?: (number | null)[] | null;
    cloud_cover?: (number | null)[] | null;
    wind_speed_10m?: (number | null)[] | null;
    wind_direction_10m?: (number | null)[] | null;
    pressure_msl?: (number | null)[] | null;
  };
  daily?: {
    time: string[];
    weather_code?: (number | null)[] | null;
    temperature_2m_max?: (number | null)[] | null;
    temperature_2m_min?: (number | null)[] | null;
    precipitation_sum?: (number | null)[] | null;
    wind_speed_10m_max?: (number | null)[] | null;
    sunrise?: (string | null)[] | null;
    sunset?: (string | null)[] | null;
  };
}

function buildUrl(lat: number, lng: number, options?: WeatherOptions, extra?: string): string {
  const tempUnit = options?.units === "imperial" ? "&temperature_unit=fahrenheit" : "";
  const windUnit = options?.units === "imperial" ? "&wind_speed_unit=mph" : "&wind_speed_unit=kmh";
  const precipUnit = options?.units === "imperial" ? "&precipitation_unit=inch" : "";

  return (
    `${BASE}?latitude=${round4(lat)}&longitude=${round4(lng)}` +
    `&current=temperature_2m,relative_humidity_2m,apparent_temperature,` +
    `is_day,precipitation,rain,showers,snowfall,weather_code,` +
    `cloud_cover,pressure_msl,surface_pressure,` +
    `wind_speed_10m,wind_direction_10m,wind_gusts_10m` +
    `&timezone=auto` +
    tempUnit +
    windUnit +
    precipUnit +
    (extra ?? "")
  );
}

function fetchOpenMeteo(url: string): Promise<OpenMeteoResponse> {
  return fetchJsonWithTimeout<OpenMeteoResponse>(url, { label: "Open-Meteo" });
}

function parseCurrentWeather(data: OpenMeteoResponse, coords: LngLat): WeatherResponse {
  const c = data.current;
  if (
    c.temperature_2m == null ||
    c.weather_code == null ||
    !Number.isFinite(c.temperature_2m) ||
    !Number.isFinite(c.weather_code)
  ) {
    throw new Error("No Open-Meteo current temperature or condition");
  }
  // Open-Meteo's local wall clock must not be interpreted in the viewer's zone.
  const localTime = Date.parse(`${c.time}Z`);
  const time =
    !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(c.time) &&
    typeof data.utc_offset_seconds === "number" &&
    Number.isFinite(data.utc_offset_seconds) &&
    Number.isFinite(localTime)
      ? new Date(localTime - data.utc_offset_seconds * 1000).toISOString()
      : c.time;
  return {
    location: coords,
    current: {
      temperature: c.temperature_2m,
      ...(c.apparent_temperature == null ? {} : { feelsLike: c.apparent_temperature }),
      ...(c.relative_humidity_2m == null ? {} : { humidity: c.relative_humidity_2m }),
      ...(c.pressure_msl == null ? {} : { pressure: c.pressure_msl }),
      ...(c.wind_speed_10m == null ? {} : { windSpeed: c.wind_speed_10m }),
      ...(c.wind_direction_10m == null ? {} : { windDirection: c.wind_direction_10m }),
      ...(c.wind_gusts_10m == null ? {} : { windGusts: c.wind_gusts_10m }),
      ...(c.precipitation == null ? {} : { precipitation: c.precipitation }),
      ...(c.cloud_cover == null ? {} : { cloudCover: c.cloud_cover }),
      weatherCode: c.weather_code,
      ...(c.is_day === 0 || c.is_day === 1 ? { isDay: c.is_day === 1 } : {}),
      time,
    },
    source: "open-meteo",
  };
}

/** Null, absent or short required columns omit only the affected forecast step. */
function parseHourly(data: OpenMeteoResponse): HourlyForecastPoint[] {
  const h = data.hourly;
  if (!h) return [];
  return h.time.flatMap((time, i) => {
    const temperature = h.temperature_2m?.[i];
    const weatherCode = h.weather_code?.[i];
    if (
      !Number.isFinite(time) ||
      temperature == null ||
      weatherCode == null ||
      !Number.isFinite(temperature) ||
      !Number.isFinite(weatherCode)
    )
      return [];
    return [
      {
        time: new Date(time * 1000).toISOString(),
        temperature,
        weatherCode,
        ...(h.precipitation_probability?.[i] == null
          ? {}
          : { precipitationProbability: h.precipitation_probability[i] }),
        ...(h.precipitation?.[i] == null ? {} : { precipitation: h.precipitation[i] }),
        ...(h.wind_speed_10m?.[i] == null ? {} : { windSpeed: h.wind_speed_10m[i] }),
        ...(h.wind_direction_10m?.[i] == null ? {} : { windDirection: h.wind_direction_10m[i] }),
        ...(h.cloud_cover?.[i] == null ? {} : { cloudCover: h.cloud_cover[i] }),
        ...(h.pressure_msl?.[i] == null ? {} : { pressure: h.pressure_msl[i] }),
      },
    ];
  });
}

function parseDaily(data: OpenMeteoResponse): DailyForecastPoint[] {
  const d = data.daily;
  if (!d) return [];
  // `timezone=auto` makes these the location's calendar days, in `timezone`.
  return d.time.flatMap((date, i) => {
    const weatherCode = d.weather_code?.[i];
    const temperatureMax = d.temperature_2m_max?.[i];
    const temperatureMin = d.temperature_2m_min?.[i];
    if (
      !date ||
      weatherCode == null ||
      temperatureMax == null ||
      temperatureMin == null ||
      ![weatherCode, temperatureMax, temperatureMin].every(Number.isFinite)
    )
      return [];
    return [
      {
        date,
        ...(data.timezone ? { timeZone: data.timezone } : {}),
        weatherCode,
        temperatureMax,
        temperatureMin,
        ...(d.precipitation_sum?.[i] == null ? {} : { precipitationSum: d.precipitation_sum[i] }),
        ...(d.wind_speed_10m_max?.[i] == null ? {} : { windSpeedMax: d.wind_speed_10m_max[i] }),
        ...(d.sunrise?.[i] == null ? {} : { sunrise: d.sunrise[i] }),
        ...(d.sunset?.[i] == null ? {} : { sunset: d.sunset[i] }),
      },
    ];
  });
}

const openMeteoProvider: WeatherProvider = {
  id: "open-meteo",
  priority: 10,

  async getCurrentWeather(coords: LngLat, options?: WeatherOptions): Promise<WeatherResponse> {
    const url = buildUrl(coords[1], coords[0], options);
    const data = await fetchOpenMeteo(url);
    return parseCurrentWeather(data, coords);
  },

  async getHourlyForecast(
    coords: LngLat,
    hours: number,
    options?: WeatherOptions,
  ): Promise<WeatherForecastResponse<HourlyForecastPoint>> {
    const url = buildUrl(
      coords[1],
      coords[0],
      options,
      `&hourly=temperature_2m,precipitation_probability,precipitation,` +
        `weather_code,cloud_cover,wind_speed_10m,wind_direction_10m,pressure_msl` +
        // Counted from the current hour, unlike `forecast_days`, which starts at midnight.
        `&forecast_hours=${hours}&timeformat=unixtime`,
    );
    const data = await fetchOpenMeteo(url);
    const points = parseHourly(data).slice(0, hours);
    if (!points.length) throw new ProviderDeclinedError("no-data");
    return { source: "open-meteo", points };
  },

  async getDailyForecast(
    coords: LngLat,
    days: number,
    options?: WeatherOptions,
  ): Promise<WeatherForecastResponse<DailyForecastPoint>> {
    const forecastDays = Math.min(days, 16);
    const url = buildUrl(
      coords[1],
      coords[0],
      options,
      `&daily=weather_code,temperature_2m_max,temperature_2m_min,` +
        `precipitation_sum,wind_speed_10m_max,sunrise,sunset` +
        `&forecast_days=${forecastDays}`,
    );
    const data = await fetchOpenMeteo(url);
    const points = parseDaily(data).slice(0, days);
    if (!points.length) throw new ProviderDeclinedError("no-data");
    return { source: "open-meteo", points };
  },
};

export function setup(ctx: IntegrationContext): void {
  ctx.registerWeatherProvider(openMeteoProvider);
}
