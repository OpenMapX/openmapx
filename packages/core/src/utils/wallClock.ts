import { createBoundedIntlCache } from "./intlCache";

/**
 * Wall-clock time in an IANA zone, through `Intl` alone: no zone database of
 * its own, so headless code (the navigation engine) can use it.
 */

type WallClockParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

const WALL_CLOCK_PATTERN = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/;
const partsFormatters = createBoundedIntlCache<Intl.DateTimeFormat, typeof Intl.DateTimeFormat>();
const shortOffsetFormatters = createBoundedIntlCache<
  Intl.DateTimeFormat,
  typeof Intl.DateTimeFormat
>();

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
  const parts = getPartsFormatter(timeZone).formatToParts(new Date(instantMs));
  let year = Number.NaN;
  let month = Number.NaN;
  let day = Number.NaN;
  let hour = Number.NaN;
  let minute = Number.NaN;
  let second = Number.NaN;
  for (const part of parts) {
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
  for (const key of ["year", "month", "day", "hour", "minute", "second"] as const) {
    if (left[key] !== right[key]) return left[key] - right[key];
  }
  return 0;
}

/** Minutes `timeZone` is ahead of UTC at the given instant (DST-aware). */
function timeZoneOffsetMinutes(timeZone: string, utcMs: number): number {
  const parts = getShortOffsetFormatter(timeZone).formatToParts(new Date(utcMs));
  const label = parts.find((part) => part.type === "timeZoneName")?.value ?? "GMT+0";
  const match = label.match(/GMT([+-])(\d{1,2})(?::?(\d{2}))?/);
  if (!match) return 0;
  return (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3] ?? 0));
}

/**
 * Resolves a local wall clock in an IANA timezone to an absolute instant.
 * Ambiguous times choose the earlier instant. Missing times (DST gaps) choose
 * the earliest valid instant at or after the requested wall clock.
 */
export function zonedWallClockToInstant(timeZone: string, wallClock: string): Date | null {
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
    const offsets = new Set<number>();
    for (const hours of [-36, -24, -12, 0, 12, 24, 36]) {
      offsets.add(timeZoneOffsetMinutes(timeZone, naiveMs + hours * 3_600_000));
    }

    const exact = [...offsets]
      .map((offset) => naiveMs - offset * 60_000)
      .filter((candidate) => compareWallClock(partsAt(timeZone, candidate), requested) === 0)
      .sort((a, b) => a - b);
    if (exact[0] !== undefined) return new Date(exact[0]);

    // The local wall clock is in a timezone discontinuity. Search only the
    // narrow transition window around the offset-derived candidates.
    const candidates = [...offsets].map((offset) => naiveMs - offset * 60_000);
    const start = Math.min(...candidates) - 3 * 3_600_000;
    const end = Math.max(...candidates) + 3 * 3_600_000;
    const stepMs = requested.second === 0 ? 60_000 : 1_000;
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

/** Local calendar date (`YYYY-MM-DD`) of an instant in `timeZone`. */
export function localDateInZone(at: Date, timeZone: string): string {
  const parts = partsAt(timeZone, at.getTime());
  return `${String(parts.year).padStart(4, "0")}-${String(parts.month).padStart(2, "0")}-${String(
    parts.day,
  ).padStart(2, "0")}`;
}
