export function getInitials(name: string | null | undefined, email: string): string {
  if (name) {
    return name
      .split(" ")
      .map((n) => n[0])
      .join("")
      .toUpperCase()
      .slice(0, 2);
  }
  return email.charAt(0).toUpperCase();
}

import type { UnitSystem } from "../types/geometry.js";

const FEET_PER_METRE = 3.28084;
const FEET_PER_MILE = 5280;
const SQ_FEET_PER_SQ_METRE = 10.7639;
const SQ_FEET_PER_ACRE = 43560;
const SQ_FEET_PER_SQ_MILE = 27_878_400;

/** A distance as guidance shows it: rounded value, unit and decimal places. */
export interface MeasurementDistanceParts {
  value: number;
  unit: "m" | "km" | "ft" | "mi";
  decimals: 0 | 1 | 2;
}

/**
 * The phone's guidance rounding, as number and unit, so other renderers (the Android
 * Auto routing card, the navigation notification) show the same distance without
 * their own rules.
 */
export function measurementDistanceParts(
  metres: number,
  system: UnitSystem = "metric",
): MeasurementDistanceParts {
  const safe = Number.isFinite(metres) ? Math.max(0, metres) : 0;
  if (system === "imperial") {
    const feet = safe * FEET_PER_METRE;
    if (feet < FEET_PER_MILE) return { value: Math.round(feet), unit: "ft", decimals: 0 };
    return { value: Math.round((feet / FEET_PER_MILE) * 100) / 100, unit: "mi", decimals: 2 };
  }
  if (safe < 1000) return { value: Math.round(safe), unit: "m", decimals: 0 };
  // Kilometres carry one decimal while single-digit (5.3 km) but none once
  // double-digit (10 km) — a second decimal is just noise at that scale. The
  // boundary keys on the rounded value so 9.96 km reads "10 km", not "10.0 km".
  const km = safe / 1000;
  const tenths = Math.round(km * 10) / 10;
  return tenths >= 10
    ? { value: Math.round(km), unit: "km", decimals: 0 }
    : { value: tenths, unit: "km", decimals: 1 };
}

const MAX_NUMBER_FORMAT_CACHE = 64;
const decimalFormatCache = new Map<string, Intl.NumberFormat>();
const durationFormatCache = new Map<string, Intl.NumberFormat>();

function cachedNumberFormat(
  cache: Map<string, Intl.NumberFormat>,
  key: string,
  locale: string,
  options: Intl.NumberFormatOptions,
): Intl.NumberFormat {
  const existing = cache.get(key);
  if (existing) return existing;
  const formatter = new Intl.NumberFormat(locale, options);
  if (cache.size >= MAX_NUMBER_FORMAT_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, formatter);
  return formatter;
}

/** A number with a fixed count of decimals in the viewer's language: "3.7", German "3,7". */
export function formatDecimal(value: number, decimals: number, locale: string): string {
  return cachedNumberFormat(decimalFormatCache, `${locale}|${decimals}`, locale, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
    useGrouping: false,
  }).format(value);
}

/** A distance as guidance shows it, with the number in the viewer's language. */
export function formatMeasurementDistance(
  metres: number,
  system: UnitSystem,
  locale: string,
): string {
  const { value, unit, decimals } = measurementDistanceParts(metres, system);
  return `${formatDecimal(value, decimals, locale)} ${unit}`;
}

/**
 * A distance as an overview shows it (route and leg totals, distance along a route),
 * where guidance's two decimals of miles are noise. Both unit systems follow one rule:
 * the small unit below one large unit, one decimal while single-digit, whole numbers
 * from 10 up ("5.3 mi", "249 mi", not "248.55 mi"). Metric is the guidance rounding.
 */
export function formatOverviewDistance(metres: number, system: UnitSystem, locale: string): string {
  if (system !== "imperial") return formatMeasurementDistance(metres, system, locale);
  const safe = Number.isFinite(metres) ? Math.max(0, metres) : 0;
  const feet = safe * FEET_PER_METRE;
  if (Math.round(feet) < FEET_PER_MILE) return `${Math.round(feet)} ft`;
  const miles = feet / FEET_PER_MILE;
  const tenths = Math.round(miles * 10) / 10;
  return tenths >= 10 ? `${Math.round(miles)} mi` : `${formatDecimal(tenths, 1, locale)} mi`;
}

export function formatArea(squareMetres: number, system: UnitSystem, locale: string): string {
  if (system === "imperial") {
    const sqFt = squareMetres * SQ_FEET_PER_SQ_METRE;
    if (sqFt < SQ_FEET_PER_ACRE) return `${Math.round(sqFt)} ft\u00B2`;
    if (sqFt < SQ_FEET_PER_SQ_MILE)
      return `${formatDecimal(sqFt / SQ_FEET_PER_ACRE, 2, locale)} ac`;
    return `${formatDecimal(sqFt / SQ_FEET_PER_SQ_MILE, 2, locale)} mi\u00B2`;
  }
  if (squareMetres < 10_000) return `${Math.round(squareMetres)} m\u00B2`;
  if (squareMetres < 1_000_000) return `${formatDecimal(squareMetres / 10_000, 2, locale)} ha`;
  return `${formatDecimal(squareMetres / 1_000_000, 2, locale)} km\u00B2`;
}

function durationPart(locale: string, unit: "second" | "minute" | "hour", value: number): string {
  return cachedNumberFormat(durationFormatCache, `${locale}|${unit}`, locale, {
    style: "unit",
    unit,
    unitDisplay: "short",
  }).format(value);
}

/**
 * Format a duration in seconds in the viewer's language, with locale unit names.
 * < 60 s  → "45 sec" / "45 Sek."
 * < 3600  → "12 min" / "12 Min."
 * ≥ 3600  → "1 hr 23 min" / "1 Std. 23 Min."
 */
export function formatDuration(seconds: number, locale: string): string {
  if (seconds < 60) return durationPart(locale, "second", Math.round(seconds));
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return durationPart(locale, "minute", minutes);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0
    ? durationPart(locale, "hour", h)
    : `${durationPart(locale, "hour", h)} ${durationPart(locale, "minute", m)}`;
}
