// SERVER-ONLY. This module imports the LGPL-3 `opening_hours` package and must
// never be reached by the client bundle. Pure types live in
// `../types/openingHoursInfo.ts` (re-exported below) so client code can refer
// to the shapes without pulling in this runtime.

import tzLookup from "@photostructure/tz-lookup";
import { LRUCache } from "lru-cache";
import type { nominatim_object } from "opening_hours";
import opening_hours from "opening_hours";
import type {
  DaySchedule,
  LocationContext,
  OpeningHoursChange,
  OpeningHoursInfo,
  OpeningHoursStatus,
  OpeningInterval,
} from "../types/openingHoursInfo";

export type {
  DaySchedule,
  LocationContext,
  OpeningHoursChange,
  OpeningHoursInfo,
  OpeningHoursStatus,
  OpeningInterval,
} from "../types/openingHoursInfo";

/**
 * Leaves out the coordinates on purpose. The library would compute sunrise and
 * sunset from them in the server's timezone, while every other time here is the
 * place's wall clock (see `placeNow`). Without them it uses 06:00 and 18:00.
 */
function buildNominatim(loc?: LocationContext): nominatim_object | undefined {
  if (!loc?.countryCode) return undefined;
  return {
    address: {
      country_code: loc.countryCode,
      state: loc.state ?? "",
    },
  };
}

function timeZoneOf(location: LocationContext | undefined): string | undefined {
  if (!location) return undefined;
  try {
    return tzLookup(location.lat, location.lon);
  } catch {
    return undefined; // invalid coordinates
  }
}

const clockFormats = new Map<string, Intl.DateTimeFormat>();

function clockFormat(timeZone: string): Intl.DateTimeFormat {
  let format = clockFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    clockFormats.set(timeZone, format);
  }
  return format;
}

/**
 * "Now" expressed in the place's local wall-clock, encoded so that the
 * `opening_hours` library — which reads a Date's *local* fields (getHours/
 * getDay) — sees the place's time rather than the server's.
 *
 * The server runs in UTC, but we don't rely on that: the returned Date's local
 * fields equal the place's wall-clock regardless of the runtime timezone,
 * because we add back the runtime's own offset. All downstream Dates the
 * library derives from this value (next-change, intervals) stay in the same
 * frame, so `fmt()` and day comparisons remain internally consistent.
 *
 * Falls back to the real `new Date()` when the timezone can't be resolved.
 */
function placeNow(timeZone: string | undefined): Date {
  const real = new Date();
  if (!timeZone) return real;
  const parts = clockFormat(timeZone).formatToParts(real);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const hour = get("hour") % 24; // Intl can emit "24" at midnight
  const wallClockUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    hour,
    get("minute"),
    get("second"),
  );
  return new Date(wallClockUtc + real.getTimezoneOffset() * 60_000);
}

const MINUTE_MS = 60_000;

/**
 * A parsed schedule with its latest verdicts. Parsing and evaluating a week
 * take milliseconds, while a result list repeats a few schedules many times
 * and is evaluated again every minute. The status depends on the place's
 * current minute and the forward week on its current hour, so each verdict is
 * reused for exactly that long.
 */
interface Schedule {
  raw: string;
  timeZone: string | undefined;
  /** Absent for malformed hours and for rules this place's jurisdiction cannot settle. */
  hours: opening_hours | undefined;
  status?: { minute: number; value: OpeningHoursStatus };
  week?: { hour: number; bitmap: string };
}

// A parsed schedule holds about 30 KB.
const schedules = new LRUCache<string, Schedule>({ max: 500 });

/** Rules that follow the sun are the only ones that read a place's coordinates. */
const SUN_EVENT = /sunrise|sunset|dawn|dusk/i;

function scheduleFor(raw: string, location: LocationContext | undefined): Schedule {
  const timeZone = timeZoneOf(location);
  const key = JSON.stringify([
    raw,
    timeZone,
    location?.countryCode,
    location?.state,
    ...(location && SUN_EVENT.test(raw) ? [location.lat, location.lon] : []),
  ]);
  let schedule = schedules.get(key);
  if (!schedule) {
    let hours: opening_hours | undefined;
    try {
      hours = new opening_hours(raw, buildNominatim(location));
    } catch {
      // Malformed syntax, or a selector we can't resolve here (a `PH` rule
      // needs a country code we may not have).
    }
    schedule = { raw, timeZone, hours };
    schedules.set(key, schedule);
  }
  return schedule;
}

function fmt(d: Date): string {
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * Upper bound for `getNextChange`. The library's iterator has no natural
 * stopping point for a rule that never changes state but still has recurring
 * date boundaries — `Mo-Su, PH 00:00-24:00` is always open, yet gets
 * re-evaluated at every public holiday. Unbounded, it walks centuries ahead
 * (~100s of CPU) until the holiday arithmetic gives out and throws, which used
 * to surface as a bogus "Closed".
 *
 * A year is a complete horizon: rules repeat annually, so anything that ever
 * changes state does so within one. Nothing beyond it is worth reporting —
 * "no change within a year" is exactly the always-open/always-closed case.
 */
function changeHorizon(now: Date): Date {
  const limit = new Date(now);
  limit.setFullYear(limit.getFullYear() + 1);
  return limit;
}

function nextChangeWithin(oh: opening_hours, now: Date): Date | undefined {
  return oh.getNextChange(now, changeHorizon(now));
}

/**
 * Builds a 7-day schedule starting from today using the library's interval API.
 * Spans stay as wall-clock strings — the client turns them into text.
 */
function buildWeekSchedule(oh: opening_hours, now: Date): DaySchedule[] {
  const schedule: DaySchedule[] = [];

  for (let i = 0; i < 7; i++) {
    const dayStart = new Date(now);
    dayStart.setDate(now.getDate() + i);
    dayStart.setHours(0, 0, 0, 0);

    const dayEnd = new Date(dayStart);
    dayEnd.setDate(dayStart.getDate() + 1);

    const intervals = oh.getOpenIntervals(dayStart, dayEnd);

    // Drop intervals in "unknown" state (ambiguous hours like "by appointment"
    // or cinema showtimes) so they don't display as definite
    const definite = intervals.filter(([start]) => {
      const t = new Date(Math.max(start.getTime(), dayStart.getTime()));
      return !oh.getUnknown(t);
    });

    // Clamp spans that run past midnight to the day they're listed under.
    const spans: OpeningInterval[] = definite.map(([start, end]) => ({
      from: start < dayStart ? "00:00" : fmt(start),
      to: end >= dayEnd ? "24:00" : fmt(end),
    }));

    schedule.push({
      weekday: dayStart.getDay(),
      intervals: spans,
      isToday: i === 0,
    });
  }

  return schedule;
}

const DAY_MS = 86_400_000;

/**
 * Whole calendar days from `from` to `to`, read from their local fields: the
 * place-local frame `placeNow` sets up. Rounding absorbs a 23- or 25-hour day.
 */
function calendarDaysBetween(from: Date, to: Date): number {
  const start = Date.UTC(from.getFullYear(), from.getMonth(), from.getDate());
  const end = Date.UTC(to.getFullYear(), to.getMonth(), to.getDate());
  return Math.round((end - start) / DAY_MS);
}

/** "YYYY-MM-DD" from a Date's local fields. */
function localIsoDate(d: Date): string {
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${month}-${day}`;
}

/**
 * Describes the upcoming flip relative to the place's own today. Counted in
 * calendar days, not weekdays: a change a week away shares today's weekday.
 */
function describeChange(nextChange: Date, now: Date, isOpen: boolean): OpeningHoursChange {
  const days = calendarDaysBetween(now, nextChange);
  const change: OpeningHoursChange = {
    kind: isOpen ? "closes" : "opens",
    at: fmt(nextChange),
    weekday: nextChange.getDay(),
    day: days === 0 ? "today" : days === 1 ? "tomorrow" : "other",
  };
  // A bare weekday reads as the coming one, so date anything a week or more out.
  return days >= 7 ? { ...change, date: localIsoDate(nextChange) } : change;
}

/**
 * Parses an OSM `opening_hours` string and returns current open/closed status.
 * Uses the `opening_hours` library for full OSM spec support including
 * public holidays, seasonal hours, sunrise/sunset, comments, and more.
 */
export function parseOpeningHours(
  raw: string | undefined,
  location?: LocationContext,
): OpeningHoursStatus | null {
  if (!raw) return null;
  const schedule = scheduleFor(raw, location);
  return statusAt(schedule, placeNow(schedule.timeZone));
}

/**
 * The status at `now`. An unevaluable schedule shows its raw value rather than
 * a definite "Closed" we can't stand behind.
 */
function statusAt(schedule: Schedule, now: Date): OpeningHoursStatus {
  const minute = Math.floor(now.getTime() / MINUTE_MS);
  if (schedule.status?.minute === minute) return schedule.status.value;

  const { hours, raw } = schedule;
  let value: OpeningHoursStatus = { isOpen: false, isUnknown: true, text: raw };
  try {
    if (hours) value = evaluateStatus(hours, now, raw);
  } catch {
    // A failed interval or next-change calculation need not invalidate
    // every independently evaluated hour in the forward week.
  }
  schedule.status = { minute, value };
  return value;
}

function evaluateStatus(oh: opening_hours, now: Date, raw: string): OpeningHoursStatus {
  const isOpen = oh.getState(now);
  const isUnknown = oh.getUnknown(now);
  const comment = oh.getComment(now);
  const nextChange = nextChangeWithin(oh, now);

  // When the current state is unknown (ambiguous hours like "by appointment",
  // cinema showtimes, etc.), don't state a definitive "Open" or "Closed"
  if (isUnknown) {
    return {
      isOpen: false,
      isUnknown: true,
      text: comment || raw,
      comment: comment ?? undefined,
      isWeekStable: oh.isWeekStable(),
    };
  }

  return {
    isOpen,
    // Absent when nothing changes within a year: always open, or always closed.
    nextChange: nextChange ? describeChange(nextChange, now, isOpen) : undefined,
    weekSchedule: buildWeekSchedule(oh, now),
    comment: comment ?? undefined,
    isWeekStable: oh.isWeekStable(),
  };
}

/**
 * Returns whether a place is open at a specific date/time.
 */
export function isOpenAt(raw: string | undefined, date: Date, location?: LocationContext): boolean {
  if (!raw) return false;
  const { hours } = scheduleFor(raw, location);
  try {
    return hours?.getState(date) === true && !hours.getUnknown(date);
  } catch {
    return false;
  }
}

/**
 * Whether a place is open right now in its own local time: undefined without
 * hours, or when they cannot be stated now (an ambiguous or unevaluable value).
 * Cheaper than `parseOpeningHours`: it builds no schedule and seeks no change.
 */
export function isOpenNow(
  raw: string | undefined,
  location?: LocationContext,
): boolean | undefined {
  if (!raw) return undefined;
  const { hours, timeZone } = scheduleFor(raw, location);
  try {
    const now = placeNow(timeZone);
    return !hours || hours.getUnknown(now) ? undefined : hours.getState(now);
  } catch {
    return undefined;
  }
}

/**
 * Returns whether a place is always open (24/7 or semantically equivalent).
 */
export function isAlwaysOpen(raw: string | undefined, location?: LocationContext): boolean {
  if (!raw) return false;
  const { hours, timeZone } = scheduleFor(raw, location);
  try {
    return hours !== undefined && alwaysOpen(hours, placeNow(timeZone));
  } catch {
    return false;
  }
}

/** Open right now with no state change ahead — i.e. 24/7 or equivalent. */
function alwaysOpen(oh: opening_hours, now: Date): boolean {
  return oh.getState(now) && nextChangeWithin(oh, now) === undefined;
}

/**
 * Builds a 168-bit (7×24) hex-encoded bitmap. Each bit `dayIdx * 24 + hour`
 * is set when the place is open at the NEXT occurrence of (dayIdx, hour)
 * from `now` — slots earlier this week roll forward to next week. Used to
 * satisfy the client-side "open at X" filter without shipping the LGPL
 * `opening_hours` library to the browser.
 *
 * Anchoring to "next occurrence" matters for date-dependent rules: with a
 * Sunday-anchored week, a Friday user filtering for Monday would have read
 * last Monday's state (e.g. wrong side of a `PH off` boundary or a one-day
 * exception). Forward-only evaluation matches the prior behavior the
 * client filter expects.
 */
function buildWeekBitmap(oh: opening_hours, now: Date, raw: string): string {
  const bits = new Uint8Array(21);
  const nowDay = now.getDay();
  const nowHour = now.getHours();

  // Only trust the parser's next check within a day for fixed clock ranges
  // with simple day selectors. Open ends with fallbacks and calendar periods
  // across DST can change before that hint. Sample all other rules hourly.
  const simpleHours =
    raw === "24/7" || /^(?:Mo|Tu|We|Th|Fr|Sa|Su|PH|off|open|closed|[0-9:, ;-])+$/i.test(raw);

  // Start at the next hour so today's current hour rolls to next week.
  let nextCheck = -Infinity;
  let previous = now;
  let open = false;
  for (let offset = 1; offset <= 168; offset++) {
    const hour = nowHour + offset;
    const localHour = hour % 24;
    const t = new Date(now);
    t.setDate(now.getDate() + Math.floor(hour / 24));
    t.setHours(localHour, 0, 0, 0);

    // Stay within one civil day and UTC offset. Date can normalize a
    // missing hour forward, so even successive slots can go backwards.
    // A positive comparison also rejects an invalid next-check date.
    const reusePrevious =
      simpleHours &&
      localHour !== 0 &&
      t.getTime() < nextCheck &&
      t.getTimezoneOffset() === previous.getTimezoneOffset() &&
      t >= previous;
    if (!reusePrevious) {
      try {
        const [state, change, unknown] = oh.getStatePair(t);
        open = state && !unknown;
        nextCheck = change?.getTime() ?? Infinity;
      } catch {
        // Leave just this bit clear and try again at the next hour.
        open = false;
        nextCheck = -Infinity;
      }
    }
    previous = t;
    if (open) {
      const i = (nowDay * 24 + hour) % 168;
      const byteIdx = i >> 3;
      bits[byteIdx] = (bits[byteIdx] ?? 0) | (1 << (7 - (i & 7)));
    }
  }

  let hex = "";
  for (const b of bits) hex += b.toString(16).padStart(2, "0");
  return hex;
}

/** The forward week from `now`; empty when the schedule cannot be evaluated. */
function weekBitmapAt(schedule: Schedule, now: Date): string {
  const hour = new Date(now).setMinutes(0, 0, 0);
  if (schedule.week?.hour === hour) return schedule.week.bitmap;
  const bitmap = schedule.hours ? buildWeekBitmap(schedule.hours, now, schedule.raw) : "";
  schedule.week = { hour, bitmap };
  return bitmap;
}

/**
 * Server-side builder for the precomputed `OpeningHoursInfo` attached to API
 * responses. Always evaluated on the server so the LGPL-3 `opening_hours`
 * library never ships to the browser.
 */
export function buildOpeningHoursInfo(
  raw: string | undefined,
  location?: LocationContext,
): OpeningHoursInfo | undefined {
  if (!raw) return undefined;
  const schedule = scheduleFor(raw, location);
  const now = placeNow(schedule.timeZone);
  const status = statusAt(schedule, now);
  return {
    status,
    // The status already checked for a change over the same one-year horizon.
    isAlwaysOpen: status.isOpen && !status.nextChange,
    weekBitmap: weekBitmapAt(schedule, now),
  };
}
