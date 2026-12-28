import { createBoundedIntlCache } from "./intlCache";

/**
 * User-selectable date/time formatting.
 *
 * The app exposes a Settings preference for how wall-clock times and calendar
 * dates are rendered (see `settingsStore`). These pure helpers map that
 * preference to a concrete string; the web app consumes them reactively through
 * the `useDateTimeFormat` hook, but they're framework-free so they can be unit
 * tested and reused (e.g. mobile) without React.
 *
 * "auto" follows the active locale's own convention (the historical behavior),
 * so it never changes how anything looked before a user opts into an override.
 */

/** Clock-time rendering preference. */
export type TimeFormat = "auto" | "12h" | "24h";

/** Calendar-date rendering preference (order + separator). */
export type DateFormat = "auto" | "dmy" | "mdy" | "ymd";

export interface ClockTimeOptions {
  locale?: string;
  timeFormat?: TimeFormat;
  /** IANA time zone (e.g. a station's local zone); defaults to the runtime zone. */
  timeZone?: string;
  /** Include seconds, for log lines and other precise times. */
  seconds?: boolean;
}

export interface CalendarDateOptions {
  locale?: string;
  dateFormat?: DateFormat;
  timeZone?: string;
}

function toDate(value: string | number | Date): Date | null {
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

const twelveHourLocales = createBoundedIntlCache<boolean, typeof Intl.DateTimeFormat>();
const clockTimeFormatters = createBoundedIntlCache<
  Intl.DateTimeFormat,
  typeof Intl.DateTimeFormat
>();
const numericDateFormatters = createBoundedIntlCache<
  Intl.DateTimeFormat,
  typeof Intl.DateTimeFormat
>();
const autoDateFormatters = createBoundedIntlCache<
  Intl.DateTimeFormat,
  typeof Intl.DateTimeFormat
>();
const relativeTimeFormatters = createBoundedIntlCache<
  Intl.RelativeTimeFormat,
  typeof Intl.RelativeTimeFormat
>();

function localeKey(locale: string | undefined): string {
  return locale === undefined ? "\0" : `l:${locale}`;
}

/**
 * The instant and zone to format `d` with: without a `timeZone`, the device's
 * wall clock written as UTC. A formatter created without a zone keeps the one
 * the device had then, so a cached one would not follow the device abroad.
 */
function zoned(d: Date, timeZone: string | undefined): [at: number, timeZone: string] {
  if (timeZone) return [d.getTime(), timeZone];
  const wallClock = new Date(Date.UTC(0, 0, 1, d.getHours(), d.getMinutes(), d.getSeconds()));
  return [wallClock.setUTCFullYear(d.getFullYear(), d.getMonth(), d.getDate()), "UTC"];
}

/** Whether times show AM/PM: the user's time-format setting, else the locale's own convention. */
export function usesTwelveHourClock(locale?: string, timeFormat: TimeFormat = "auto"): boolean {
  if (timeFormat !== "auto") return timeFormat === "12h";
  const key = localeKey(locale);
  let twelveHour = twelveHourLocales.get(Intl.DateTimeFormat, key);
  if (twelveHour === undefined) {
    const { hour12 } = new Intl.DateTimeFormat(locale, { hour: "numeric" }).resolvedOptions();
    twelveHour = hour12 === true;
    twelveHourLocales.set(Intl.DateTimeFormat, key, twelveHour);
  }
  return twelveHour;
}

/** Format a timestamp as a short wall-clock time per preference: "5:00 PM", "05:00", "17:00". */
export function formatClockTime(
  value: string | number | Date,
  { locale, timeFormat, timeZone, seconds }: ClockTimeOptions = {},
): string {
  const d = toDate(value);
  if (!d) return "";
  const hour12 = usesTwelveHourClock(locale, timeFormat);
  const [at, zone] = zoned(d, timeZone);
  const key = `${localeKey(locale)}\0${hour12 ? "1" : "0"}\0${seconds ? "1" : "0"}\0${zone}`;
  let formatter = clockTimeFormatters.get(Intl.DateTimeFormat, key);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat(locale, {
      hour: hour12 ? "numeric" : "2-digit",
      minute: "2-digit",
      hour12,
      ...(seconds ? { second: "2-digit" } : {}),
      timeZone: zone,
    });
    clockTimeFormatters.set(Intl.DateTimeFormat, key, formatter);
  }
  return formatter.format(at);
}

/** Extract zero-padded year/month/day parts in the given zone (locale-independent). */
function numericDateParts(
  d: Date,
  timeZone?: string,
): { year: string; month: string; day: string } {
  const [at, zone] = zoned(d, timeZone);
  let formatter = numericDateFormatters.get(Intl.DateTimeFormat, zone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-US", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      timeZone: zone,
    });
    numericDateFormatters.set(Intl.DateTimeFormat, zone, formatter);
  }
  const parts = formatter.formatToParts(at);
  let year = "";
  let month = "";
  let day = "";
  for (const part of parts) {
    if (part.type === "year") year = part.value;
    else if (part.type === "month") month = part.value;
    else if (part.type === "day") day = part.value;
  }
  return { year, month, day };
}

/** Format a timestamp as a numeric calendar date per preference. */
export function formatCalendarDate(
  value: string | number | Date,
  { locale, dateFormat = "auto", timeZone }: CalendarDateOptions = {},
): string {
  const d = toDate(value);
  if (!d) return "";
  if (dateFormat === "auto") {
    const [at, zone] = zoned(d, timeZone);
    const key = `${localeKey(locale)}\0${zone}`;
    let formatter = autoDateFormatters.get(Intl.DateTimeFormat, key);
    if (formatter === undefined) {
      formatter = new Intl.DateTimeFormat(locale ?? [], {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        timeZone: zone,
      });
      autoDateFormatters.set(Intl.DateTimeFormat, key, formatter);
    }
    return formatter.format(at);
  }
  const { year, month, day } = numericDateParts(d, timeZone);
  switch (dateFormat) {
    case "dmy":
      return `${day}.${month}.${year}`;
    case "mdy":
      return `${month}/${day}/${year}`;
    case "ymd":
      return `${year}-${month}-${day}`;
  }
}

/** Format a timestamp as a date followed by a wall-clock time, both per preference. */
export function formatDateAndTime(
  value: string | number | Date,
  options: ClockTimeOptions & CalendarDateOptions = {},
): string {
  const date = formatCalendarDate(value, options);
  const time = formatClockTime(value, options);
  if (!date || !time) return date || time;
  return `${date}, ${time}`;
}

export interface RelativeTimeOptions {
  locale?: string;
  /** Reference instant "now" is measured from. Defaults to `Date.now()`; tests pin this. */
  now?: number;
}

// Largest-unit-first so a 2-day-old timestamp reads "2 days ago" rather than
// "2880 minutes ago". Months and years are 30 and 365 days, which is as
// coarse as the wording is. "second" is last and always matches (its own
// threshold is 1), so the loop always terminates.
const RELATIVE_TIME_UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 365 * 86400],
  ["month", 30 * 86400],
  ["day", 86400],
  ["hour", 3600],
  ["minute", 60],
  ["second", 1],
];

/**
 * Format a timestamp as a locale-aware relative time (e.g. "5 minutes ago").
 * A moment less than a minute ahead is clock skew between this device and the
 * server that stamped it, and reads as "now" rather than "in 5 seconds".
 */
export function formatRelativeTime(
  value: string | number | Date,
  { locale, now }: RelativeTimeOptions = {},
): string {
  const d = toDate(value);
  if (!d) return "";
  const diffSeconds = Math.round((d.getTime() - (now ?? Date.now())) / 1000);
  const key = localeKey(locale);
  let rtf = relativeTimeFormatters.get(Intl.RelativeTimeFormat, key);
  if (rtf === undefined) {
    rtf = new Intl.RelativeTimeFormat(locale ?? [], { numeric: "auto" });
    relativeTimeFormatters.set(Intl.RelativeTimeFormat, key, rtf);
  }
  if (diffSeconds > 0 && diffSeconds < 60) return rtf.format(0, "second");
  for (const [unit, secondsInUnit] of RELATIVE_TIME_UNITS) {
    if (Math.abs(diffSeconds) >= secondsInUnit || unit === "second") {
      return rtf.format(Math.round(diffSeconds / secondsInUnit), unit);
    }
  }
  return rtf.format(diffSeconds, "second");
}

export interface RecentOrDateOptions extends ClockTimeOptions, CalendarDateOptions {
  /** Reference instant "now" is measured from. Defaults to `Date.now()`; tests pin this. */
  now?: number;
}

const DAY_MS = 86_400_000;

/**
 * Relative wording for something that happened within the last day ("5 minutes
 * ago"), the date and time per the user's preferences once it is older.
 */
export function formatRecentOrDateTime(
  value: string | number | Date,
  options: RecentOrDateOptions = {},
): string {
  const d = toDate(value);
  if (!d) return "";
  const now = options.now ?? Date.now();
  if (Math.abs(now - d.getTime()) < DAY_MS) {
    return formatRelativeTime(d, { locale: options.locale, now });
  }
  return formatDateAndTime(d, options);
}
