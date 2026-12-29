import type { LngLat } from "../types/geometry";
import { solarAltitudeDeg } from "./solar";

/** Selects artwork only; solar position is not a provider measurement. */
export function weatherIconIsDay(
  isDay: boolean | undefined,
  time: string,
  location?: LngLat,
): boolean {
  if (isDay !== undefined) return isDay;
  const date = new Date(time);
  if (!Number.isFinite(date.getTime())) return true;
  return location ? solarAltitudeDeg(date, location[1], location[0]) > 0 : true;
}

interface CodeEntry {
  description: string;
  dayIcon: string;
  nightIcon: string;
}

/**
 * WMO weather interpretation codes mapped to Basmilius Meteocons (fill variant).
 * Icon names match the `@iconify-json/meteocons` package.
 * @see https://github.com/basmilius/weather-icons
 */
const WMO_CODES: Record<number, CodeEntry> = {
  0: {
    description: "Clear sky",
    dayIcon: "clear-day-fill",
    nightIcon: "clear-night-fill",
  },
  1: {
    description: "Mainly clear",
    dayIcon: "partly-cloudy-day-fill",
    nightIcon: "partly-cloudy-night-fill",
  },
  2: {
    description: "Partly cloudy",
    dayIcon: "partly-cloudy-day-fill",
    nightIcon: "partly-cloudy-night-fill",
  },
  3: {
    description: "Overcast",
    dayIcon: "overcast-fill",
    nightIcon: "overcast-fill",
  },
  4: {
    description: "Smoke",
    dayIcon: "smoke-fill",
    nightIcon: "smoke-fill",
  },
  5: {
    description: "Haze",
    dayIcon: "haze-day-fill",
    nightIcon: "haze-night-fill",
  },
  6: {
    description: "Dust",
    dayIcon: "dust-fill",
    nightIcon: "dust-fill",
  },
  10: {
    description: "Mist",
    dayIcon: "mist-fill",
    nightIcon: "mist-fill",
  },
  45: {
    description: "Fog",
    dayIcon: "fog-day-fill",
    nightIcon: "fog-night-fill",
  },
  48: {
    description: "Depositing rime fog",
    dayIcon: "extreme-day-fog-fill",
    nightIcon: "extreme-night-fog-fill",
  },
  51: {
    description: "Light drizzle",
    dayIcon: "partly-cloudy-day-drizzle-fill",
    nightIcon: "partly-cloudy-night-drizzle-fill",
  },
  53: {
    description: "Moderate drizzle",
    dayIcon: "overcast-day-drizzle-fill",
    nightIcon: "overcast-night-drizzle-fill",
  },
  55: {
    description: "Dense drizzle",
    dayIcon: "extreme-day-drizzle-fill",
    nightIcon: "extreme-night-drizzle-fill",
  },
  56: {
    description: "Light freezing drizzle",
    dayIcon: "overcast-day-sleet-fill",
    nightIcon: "overcast-night-sleet-fill",
  },
  57: {
    description: "Dense freezing drizzle",
    dayIcon: "extreme-day-sleet-fill",
    nightIcon: "extreme-night-sleet-fill",
  },
  61: {
    description: "Slight rain",
    dayIcon: "partly-cloudy-day-rain-fill",
    nightIcon: "partly-cloudy-night-rain-fill",
  },
  63: {
    description: "Moderate rain",
    dayIcon: "overcast-day-rain-fill",
    nightIcon: "overcast-night-rain-fill",
  },
  65: {
    description: "Heavy rain",
    dayIcon: "extreme-day-rain-fill",
    nightIcon: "extreme-night-rain-fill",
  },
  66: {
    description: "Light freezing rain",
    dayIcon: "overcast-day-sleet-fill",
    nightIcon: "overcast-night-sleet-fill",
  },
  67: {
    description: "Heavy freezing rain",
    dayIcon: "extreme-day-sleet-fill",
    nightIcon: "extreme-night-sleet-fill",
  },
  68: {
    description: "Light rain and snow",
    dayIcon: "partly-cloudy-day-sleet-fill",
    nightIcon: "partly-cloudy-night-sleet-fill",
  },
  69: {
    description: "Rain and snow",
    dayIcon: "overcast-day-sleet-fill",
    nightIcon: "overcast-night-sleet-fill",
  },
  71: {
    description: "Slight snowfall",
    dayIcon: "partly-cloudy-day-snow-fill",
    nightIcon: "partly-cloudy-night-snow-fill",
  },
  73: {
    description: "Moderate snowfall",
    dayIcon: "overcast-day-snow-fill",
    nightIcon: "overcast-night-snow-fill",
  },
  75: {
    description: "Heavy snowfall",
    dayIcon: "extreme-day-snow-fill",
    nightIcon: "extreme-night-snow-fill",
  },
  77: {
    description: "Snow grains",
    dayIcon: "overcast-day-snow-fill",
    nightIcon: "overcast-night-snow-fill",
  },
  80: {
    description: "Slight rain showers",
    dayIcon: "partly-cloudy-day-rain-fill",
    nightIcon: "partly-cloudy-night-rain-fill",
  },
  81: {
    description: "Moderate rain showers",
    dayIcon: "overcast-day-rain-fill",
    nightIcon: "overcast-night-rain-fill",
  },
  82: {
    description: "Violent rain showers",
    dayIcon: "extreme-day-rain-fill",
    nightIcon: "extreme-night-rain-fill",
  },
  83: {
    description: "Light rain and snow showers",
    dayIcon: "partly-cloudy-day-sleet-fill",
    nightIcon: "partly-cloudy-night-sleet-fill",
  },
  84: {
    description: "Rain and snow showers",
    dayIcon: "overcast-day-sleet-fill",
    nightIcon: "overcast-night-sleet-fill",
  },
  85: {
    description: "Slight snow showers",
    dayIcon: "partly-cloudy-day-snow-fill",
    nightIcon: "partly-cloudy-night-snow-fill",
  },
  86: {
    description: "Heavy snow showers",
    dayIcon: "extreme-day-snow-fill",
    nightIcon: "extreme-night-snow-fill",
  },
  89: {
    description: "Light hail showers",
    dayIcon: "partly-cloudy-day-hail-fill",
    nightIcon: "partly-cloudy-night-hail-fill",
  },
  90: {
    description: "Hail showers",
    dayIcon: "overcast-day-hail-fill",
    nightIcon: "overcast-night-hail-fill",
  },
  95: {
    description: "Thunderstorm",
    dayIcon: "thunderstorms-day-fill",
    nightIcon: "thunderstorms-night-fill",
  },
  96: {
    description: "Thunderstorm with slight hail",
    dayIcon: "thunderstorms-day-overcast-fill",
    nightIcon: "thunderstorms-night-overcast-fill",
  },
  97: {
    description: "Heavy thunderstorm",
    dayIcon: "thunderstorms-day-extreme-fill",
    nightIcon: "thunderstorms-night-extreme-fill",
  },
  99: {
    description: "Thunderstorm with heavy hail",
    dayIcon: "thunderstorms-day-extreme-fill",
    nightIcon: "thunderstorms-night-extreme-fill",
  },
};

const FALLBACK: CodeEntry = {
  description: "Unknown",
  dayIcon: "overcast-day-fill",
  nightIcon: "overcast-night-fill",
};

export function weatherCodeToDescription(code: number): string {
  return (WMO_CODES[code] ?? FALLBACK).description;
}

export function weatherCodeToIcon(code: number, isDay: boolean): string;
export function weatherCodeToIcon(code: number, isDay?: boolean): string | undefined;
export function weatherCodeToIcon(code: number, isDay?: boolean): string | undefined {
  if (isDay === undefined) return undefined;
  const entry = WMO_CODES[code] ?? FALLBACK;
  return isDay ? entry.dayIcon : entry.nightIcon;
}
