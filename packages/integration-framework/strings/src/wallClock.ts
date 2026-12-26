const WALL_CLOCK = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/;
const TIME_OF_DAY = /^(\d{2}):(\d{2})$/;
const MAX_FORMATTER_CACHE_ENTRIES = 256;

let activeDateTimeFormatCtor: typeof Intl.DateTimeFormat | undefined;
const wallClockFormatters = new Map<string, Intl.DateTimeFormat>();

type WallClockFormatKind = "time" | "date" | "dateTime";

function getWallClockFormatter(kind: WallClockFormatKind, locale: string): Intl.DateTimeFormat {
  if (Intl.DateTimeFormat !== activeDateTimeFormatCtor) {
    wallClockFormatters.clear();
    activeDateTimeFormatCtor = Intl.DateTimeFormat;
  }
  const key = `${kind}\0${locale}`;
  let formatter = wallClockFormatters.get(key);
  if (formatter !== undefined) {
    if (wallClockFormatters.size >= MAX_FORMATTER_CACHE_ENTRIES) {
      wallClockFormatters.delete(key);
      wallClockFormatters.set(key, formatter);
    }
    return formatter;
  }
  const options: Intl.DateTimeFormatOptions =
    kind === "time"
      ? { timeZone: "UTC", timeStyle: "short" }
      : kind === "date"
        ? { timeZone: "UTC", dateStyle: "medium" }
        : { timeZone: "UTC", dateStyle: "medium", timeStyle: "short" };
  formatter = new Intl.DateTimeFormat(locale, options);
  if (wallClockFormatters.size >= MAX_FORMATTER_CACHE_ENTRIES) {
    const oldest = wallClockFormatters.keys().next().value;
    if (oldest !== undefined) wallClockFormatters.delete(oldest);
  }
  wallClockFormatters.set(key, formatter);
  return formatter;
}

/**
 * A wall-clock date, date and time of day, or time of day alone
 * (`2026-12-24`, `2026-12-24T14:00`, `14:00`), in the reader's locale ("Dec
 * 24, 2026", "24.12.2026, 14:00", "2:00 PM"). It is formatted as it is
 * written, in UTC, so it is never shifted into the reader's time zone. Text
 * that is none of these is returned as it is.
 */
export function formatWallClock(value: string, locale: string): string {
  const time = TIME_OF_DAY.exec(value);
  if (time) {
    const at = Date.UTC(1970, 0, 1, Number(time[1]), Number(time[2]));
    return getWallClockFormatter("time", locale).format(at);
  }
  const match = WALL_CLOCK.exec(value);
  if (!match) return value;
  const [, year, month, day, hour, minute] = match;
  const at = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    hour === undefined ? 0 : Number(hour),
    minute === undefined ? 0 : Number(minute),
  );
  if (!Number.isFinite(at)) return value;
  return getWallClockFormatter(hour === undefined ? "date" : "dateTime", locale).format(at);
}
