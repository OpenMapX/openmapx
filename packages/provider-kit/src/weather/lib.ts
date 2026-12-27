/**
 * Shared helpers for concrete weather providers.
 *
 * Anything generic enough to appear in 2+ providers lives here: provider-
 * specific URL builders, response parsers, and symbol-code → WMO maps stay
 * in each provider because every upstream uses a different vocabulary.
 */

import type { LngLat } from "@openmapx/core";
import { fetchJson } from "@openmapx/core/http/fetchJson";
import { timeZoneAt } from "@openmapx/core/utils/timezone";

/** Default HTTP timeout for upstream weather APIs. */
export const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

/**
 * Round to 4 decimal places. Used throughout for coordinate stability and
 * cache-key normalization: same coord ± floating noise should hit the same
 * URL.
 */
export function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

export interface FetchWithTimeoutOptions {
  /** Override the default timeout. */
  timeoutMs?: number;
  /** Extra headers merged with `User-Agent`. */
  headers?: Record<string, string>;
  /** Upstream name used in error messages (e.g. `"Open-Meteo"`). */
  label?: string;
}

/**
 * Fetch JSON with `User-Agent` + `AbortController`-based timeout. Throws on
 * non-2xx with the upstream's `label` baked into the message so a caller
 * always knows which provider failed without re-wrapping the error.
 */
export async function fetchJsonWithTimeout<T>(
  url: string,
  options: FetchWithTimeoutOptions = {},
): Promise<T> {
  const { timeoutMs = DEFAULT_FETCH_TIMEOUT_MS, headers, label = "Weather" } = options;
  return fetchJson<T>(url, { timeoutMs, headers, label });
}

const MAX_CACHED_ZONES = 256;
let activeDateTimeFormat: typeof Intl.DateTimeFormat | undefined;
const validTimeZones = new Map<string, boolean>();
const localDayFormatters = new Map<string, Intl.DateTimeFormat>();

function syncIntlCaches(): typeof Intl.DateTimeFormat {
  const ctor = Intl.DateTimeFormat;
  if (ctor !== activeDateTimeFormat) {
    validTimeZones.clear();
    localDayFormatters.clear();
    activeDateTimeFormat = ctor;
  }
  return ctor;
}

function getLocalDayFormatter(timeZone: string): Intl.DateTimeFormat {
  const ctor = syncIntlCaches();
  const cached = localDayFormatters.get(timeZone);
  if (cached !== undefined) {
    if (localDayFormatters.size >= MAX_CACHED_ZONES) {
      localDayFormatters.delete(timeZone);
      localDayFormatters.set(timeZone, cached);
    }
    return cached;
  }
  const formatter = new ctor("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  if (localDayFormatters.size >= MAX_CACHED_ZONES) {
    const oldest = localDayFormatters.keys().next().value;
    if (oldest !== undefined) localDayFormatters.delete(oldest);
  }
  localDayFormatters.set(timeZone, formatter);
  return formatter;
}

/**
 * The IANA zone whose calendar days a daily forecast for `coords` reports, or
 * `"UTC"` when the coordinate has no zone the platform recognizes.
 */
export function forecastTimeZone(coords: LngLat): string {
  const zone = timeZoneAt(coords[1], coords[0]);
  if (!zone) return "UTC";
  const ctor = syncIntlCaches();
  const cached = validTimeZones.get(zone);
  if (cached !== undefined) {
    if (validTimeZones.size >= MAX_CACHED_ZONES) {
      validTimeZones.delete(zone);
      validTimeZones.set(zone, cached);
    }
    return cached ? zone : "UTC";
  }
  let valid = false;
  try {
    new ctor("en-CA", { timeZone: zone });
    valid = true;
  } catch {
    valid = false;
  }
  if (validTimeZones.size >= MAX_CACHED_ZONES) {
    const oldest = validTimeZones.keys().next().value;
    if (oldest !== undefined) validTimeZones.delete(oldest);
  }
  validTimeZones.set(zone, valid);
  return valid ? zone : "UTC";
}

export interface LocalDay<T> {
  /** Calendar date in the grouping zone, `YYYY-MM-DD`. */
  date: string;
  /** The day's records, in input order. */
  records: T[];
  /** The record nearest local noon by wall clock; on a tie, the later one. */
  noon: T;
}

const NOON_MINUTE = 12 * 60;

/**
 * Groups time-stamped records by the calendar date of their instant in
 * `timeZone`, in order of first appearance. A day on which daylight saving time
 * starts or ends keeps all of its 23 or 25 hours. Records whose time cannot be
 * read are skipped.
 */
export function groupByLocalDay<T>(
  records: readonly T[],
  instantOf: (record: T) => string | number,
  timeZone: string,
): LocalDay<T>[] {
  const format = getLocalDayFormatter(timeZone);
  const days = new Map<string, LocalDay<T> & { noonDistance: number }>();
  for (const record of records) {
    const instant = instantOf(record);
    const ms = typeof instant === "number" ? instant : Date.parse(instant);
    if (!Number.isFinite(ms)) continue;
    const parts = format.formatToParts(ms);
    let year = "";
    let month = "";
    let dayPart = "";
    let hour = "";
    let minute = "";
    for (const part of parts) {
      switch (part.type) {
        case "year":
          year = part.value;
          break;
        case "month":
          month = part.value;
          break;
        case "day":
          dayPart = part.value;
          break;
        case "hour":
          hour = part.value;
          break;
        case "minute":
          minute = part.value;
          break;
      }
    }
    const date = `${year}-${month}-${dayPart}`;
    const noonDistance = Math.abs(Number(hour) * 60 + Number(minute) - NOON_MINUTE);
    const day = days.get(date);
    if (!day) {
      days.set(date, { date, records: [record], noon: record, noonDistance });
      continue;
    }
    day.records.push(record);
    if (noonDistance <= day.noonDistance) {
      day.noon = record;
      day.noonDistance = noonDistance;
    }
  }
  const result: LocalDay<T>[] = [];
  for (const { date, records: dayRecords, noon } of days.values()) {
    result.push({ date, records: dayRecords, noon });
  }
  return result;
}
