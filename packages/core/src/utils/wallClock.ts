import { createBoundedIntlCache } from "./intlCache";

/**
 * Wall-clock time in an IANA zone, through `Intl` alone: no zone database of
 * its own, so code that knows the zone need not load one.
 */

type WallClockParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

type DayOffsetInfo = {
  constant: boolean;
  offsetMinutes: number;
};

const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
// Keep probe timestamps comfortably inside ECMAScript's valid Date range.
const MAX_CACHED_DAY_START_MS = 8.6e15;
const DAY_OFFSET_CACHE_MAX_ENTRIES = 4096;
const DAY_PROBE_OFFSETS_HOURS = [-36, -12, 12, 36, 60] as const;
const FALLBACK_PROBE_OFFSETS_HOURS = [-36, -24, -12, 0, 12, 24, 36] as const;

const WALL_CLOCK_PATTERN = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/;
const SHORT_OFFSET_PATTERN = /GMT([+-])(\d{1,2})(?::?(\d{2}))?/;
const partsFormatters = createBoundedIntlCache<Intl.DateTimeFormat, typeof Intl.DateTimeFormat>();
const shortOffsetFormatters = createBoundedIntlCache<
  Intl.DateTimeFormat,
  typeof Intl.DateTimeFormat
>();
const dayOffsetCache = createBoundedIntlCache<DayOffsetInfo, typeof Intl.DateTimeFormat>(
  DAY_OFFSET_CACHE_MAX_ENTRIES,
);

function getPartsFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = partsFormatters.get(Intl.DateTimeFormat, timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    partsFormatters.set(Intl.DateTimeFormat, timeZone, formatter);
  }
  return formatter;
}

function getShortOffsetFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = shortOffsetFormatters.get(Intl.DateTimeFormat, timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      timeZoneName: "shortOffset",
    });
    shortOffsetFormatters.set(Intl.DateTimeFormat, timeZone, formatter);
  }
  return formatter;
}

function partsAt(timeZone: string, instantMs: number): WallClockParts {
  const parts = getPartsFormatter(timeZone).formatToParts(instantMs);
  let year = Number.NaN;
  let month = Number.NaN;
  let day = Number.NaN;
  let hour = Number.NaN;
  let minute = Number.NaN;
  let second = Number.NaN;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    switch (part.type) {
      case "year":
        year = Number(part.value);
        break;
      case "month":
        month = Number(part.value);
        break;
      case "day":
        day = Number(part.value);
        break;
      case "hour":
        hour = Number(part.value);
        break;
      case "minute":
        minute = Number(part.value);
        break;
      case "second":
        second = Number(part.value);
        break;
    }
  }
  return { year, month, day, hour, minute, second };
}

function compareWallClock(left: WallClockParts, right: WallClockParts): number {
  if (left.year !== right.year) return left.year - right.year;
  if (left.month !== right.month) return left.month - right.month;
  if (left.day !== right.day) return left.day - right.day;
  if (left.hour !== right.hour) return left.hour - right.hour;
  if (left.minute !== right.minute) return left.minute - right.minute;
  return left.second - right.second;
}

function shortOffsetLabel(timeZone: string, utcMs: number): string | undefined {
  const parts = getShortOffsetFormatter(timeZone).formatToParts(utcMs);
  for (const part of parts) {
    if (part.type === "timeZoneName") return part.value;
  }
  return undefined;
}

/** Only a complete, whole-minute offset can establish a constant day. */
function probeOffsetMinutes(timeZone: string, utcMs: number): number | null {
  let label: string | undefined;
  try {
    label = shortOffsetLabel(timeZone, utcMs);
  } catch {
    // Some Intl implementations support calendar parts but not shortOffset.
    return null;
  }
  if (label === "GMT") return 0;
  const match = label && /^GMT([+-])(\d{1,2})(?::([0-5]\d))?$/.exec(label);
  if (!match || Number(match[2]) > 23) return null;
  return (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3] ?? 0));
}

/**
 * Checks whether `timeZone` holds a single whole-minute UTC offset across
 * `[dayStartMs - 36h, dayStartMs + 60h]` and verifies midnight with `partsAt`
 * so sub-minute LMT offsets and DST transition days fall back to full resolution.
 */
function getDayOffsetInfo(timeZone: string, utcDay: number): DayOffsetInfo {
  const dayStartMs = utcDay * MS_PER_DAY;
  if (!Number.isFinite(dayStartMs) || Math.abs(dayStartMs) > MAX_CACHED_DAY_START_MS) {
    return { constant: false, offsetMinutes: 0 };
  }
  const key = `${timeZone}\0${utcDay}`;
  const cached = dayOffsetCache.get(Intl.DateTimeFormat, key);
  if (cached !== undefined) return cached;

  const firstOffset = probeOffsetMinutes(
    timeZone,
    dayStartMs + DAY_PROBE_OFFSETS_HOURS[0] * MS_PER_HOUR,
  );
  if (firstOffset === null) return { constant: false, offsetMinutes: 0 };
  let allEqual = true;
  for (let i = 1; i < DAY_PROBE_OFFSETS_HOURS.length; i++) {
    const hours = DAY_PROBE_OFFSETS_HOURS[i];
    if (hours === undefined) continue;
    const offset = probeOffsetMinutes(timeZone, dayStartMs + hours * MS_PER_HOUR);
    if (offset === null) return { constant: false, offsetMinutes: 0 };
    if (offset !== firstOffset) {
      allEqual = false;
      break;
    }
  }

  let info: DayOffsetInfo;
  if (allEqual) {
    const verified = partsAt(timeZone, dayStartMs - firstOffset * MS_PER_MINUTE);
    const utcDate = new Date(dayStartMs);
    const utcYear = utcDate.getUTCFullYear();
    if (
      utcYear >= 2 &&
      verified.year === utcYear &&
      verified.month === utcDate.getUTCMonth() + 1 &&
      verified.day === utcDate.getUTCDate() &&
      verified.hour === 0 &&
      verified.minute === 0 &&
      verified.second === 0
    ) {
      info = { constant: true, offsetMinutes: firstOffset };
    } else {
      info = { constant: false, offsetMinutes: 0 };
    }
  } else {
    info = { constant: false, offsetMinutes: 0 };
  }

  dayOffsetCache.set(Intl.DateTimeFormat, key, info);
  return info;
}

/**
 * Resolves a local wall clock in an IANA timezone to an absolute instant.
 * Ambiguous times choose the earlier instant. Missing times (DST gaps) choose
 * the earliest valid instant at or after the requested wall clock.
 */
export function zonedWallClockToInstant(timeZone: string, wallClock: string): Date | null {
  return resolveWallClock(timeZone, wallClock, "earliest");
}

/** Recurring road restrictions follow the feed's offset correction
 * convention when the local clock repeats or skips a time. */
export function roadOccurrenceInstant(timeZone: string, wallClock: string): Date | null {
  return resolveWallClock(timeZone, wallClock, "nominalUtcOffset");
}

function resolveWallClock(
  timeZone: string,
  wallClock: string,
  disambiguation: "earliest" | "nominalUtcOffset",
): Date | null {
  const match = wallClock.match(WALL_CLOCK_PATTERN);
  if (!match) return null;

  const requested: WallClockParts = {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4]),
    minute: Number(match[5]),
    second: Number(match[6] ?? 0),
  };
  const naiveMs = Date.UTC(
    requested.year,
    requested.month - 1,
    requested.day,
    requested.hour,
    requested.minute,
    requested.second,
  );
  const normalized = new Date(naiveMs);
  if (
    normalized.getUTCFullYear() !== requested.year ||
    normalized.getUTCMonth() + 1 !== requested.month ||
    normalized.getUTCDate() !== requested.day ||
    normalized.getUTCHours() !== requested.hour ||
    normalized.getUTCMinutes() !== requested.minute ||
    normalized.getUTCSeconds() !== requested.second
  ) {
    return null;
  }

  try {
    const dayInfo = getDayOffsetInfo(timeZone, Math.floor(naiveMs / MS_PER_DAY));
    if (dayInfo.constant) {
      return new Date(naiveMs - dayInfo.offsetMinutes * MS_PER_MINUTE);
    }

    if (disambiguation === "nominalUtcOffset") {
      // The publisher starts with the offset at the nominal UTC instant.
      // During a fold this selects the corresponding occurrence. In a gap
      // the correction alternates between two times, so take the later one.
      let candidate = naiveMs;
      for (let pass = 0; pass < 3; pass++) {
        const { year, month, day, hour, minute, second } = partsAt(timeZone, candidate);
        const delta = naiveMs - Date.UTC(year, month - 1, day, hour, minute, second);
        if (!delta) break;
        candidate += pass === 2 ? Math.max(delta, 0) : delta;
      }
      return new Date(candidate);
    }

    const offsets = new Set<number>();
    for (const hours of FALLBACK_PROBE_OFFSETS_HOURS) {
      // Preserve the original candidate search, including historical sub-minute offsets.
      const label = shortOffsetLabel(timeZone, naiveMs + hours * MS_PER_HOUR);
      const offset = label?.match(SHORT_OFFSET_PATTERN);
      offsets.add(
        offset
          ? (offset[1] === "-" ? -1 : 1) * (Number(offset[2]) * 60 + Number(offset[3] ?? 0))
          : 0,
      );
    }

    const exact = [...offsets]
      .map((offset) => naiveMs - offset * MS_PER_MINUTE)
      .filter((candidate) => compareWallClock(partsAt(timeZone, candidate), requested) === 0)
      .sort((a, b) => a - b);
    if (exact[0] !== undefined) return new Date(exact[0]);

    // The local wall clock is in a timezone discontinuity. Search only the
    // narrow transition window around the offset-derived candidates.
    const candidates = [...offsets].map((offset) => naiveMs - offset * MS_PER_MINUTE);
    const start = Math.min(...candidates) - 3 * MS_PER_HOUR;
    const end = Math.max(...candidates) + 3 * MS_PER_HOUR;
    const stepMs = requested.second === 0 ? MS_PER_MINUTE : 1_000;
    for (let instantMs = start; instantMs <= end; instantMs += stepMs) {
      const local = partsAt(timeZone, instantMs);
      if (
        local.year === requested.year &&
        local.month === requested.month &&
        local.day === requested.day &&
        compareWallClock(local, requested) >= 0
      ) {
        return new Date(instantMs);
      }
    }
    return null;
  } catch {
    return null;
  }
}

function formatCalendarDate(year: number, month: number, day: number): string {
  const y = year >= 0 && year < 1000 ? String(year).padStart(4, "0") : String(year);
  const m = month < 10 ? `0${month}` : String(month);
  const d = day < 10 ? `0${day}` : String(day);
  return `${y}-${m}-${d}`;
}

/** Local calendar date (`YYYY-MM-DD`) of an instant in `timeZone`. */
export function localDateInZone(at: Date, timeZone: string): string {
  const ms = at.getTime();
  if (Number.isFinite(ms)) {
    const dayInfo = getDayOffsetInfo(timeZone, Math.floor(ms / MS_PER_DAY));
    if (dayInfo.constant) {
      const shifted = new Date(ms + dayInfo.offsetMinutes * MS_PER_MINUTE);
      return formatCalendarDate(
        shifted.getUTCFullYear(),
        shifted.getUTCMonth() + 1,
        shifted.getUTCDate(),
      );
    }
  }
  const parts = partsAt(timeZone, ms);
  return `${String(parts.year).padStart(4, "0")}-${String(parts.month).padStart(2, "0")}-${String(
    parts.day,
  ).padStart(2, "0")}`;
}
