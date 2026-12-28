// SERVER-ONLY. This module imports the LGPL-3 `opening_hours` package and must
// never be reached by the client bundle. Pure types live in
// `../types/openingHoursInfo.ts` (re-exported below) so client code can refer
// to the shapes without pulling in this runtime.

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
import { placeTimeZone } from "../utils/placeTimeZone";

export type {
  DaySchedule,
  LocationContext,
  OpeningHoursChange,
  OpeningHoursInfo,
  OpeningHoursStatus,
  OpeningInterval,
} from "../types/openingHoursInfo";

/**
 * The library lists these states under their names in two languages, and by
 * their code it finds the one without the public holidays.
 */
const STATE_NAMES: Record<string, string> = {
  "CH-FR": "Freiburg",
  "CH-TI": "Tessin",
  "ES-CT": "Cataluña",
  "ES-NC": "Comunidad Foral de Navarra",
};

/** The place as the library reads it, with `sun` where the hours follow the sun. */
function buildNominatim(
  loc: LocationContext | undefined,
  sun: SunPosition | undefined,
): nominatim_object | undefined {
  if (!loc?.countryCode) return sun;
  const state = loc.state && (STATE_NAMES[loc.state] ?? loc.state);
  return {
    ...sun,
    address: {
      country_code: loc.countryCode,
      "ISO3166-2-lvl4": state,
      state: state ?? "",
    },
  };
}

function timeZoneOf(location: LocationContext | undefined): string | undefined {
  return location && (placeTimeZone(location.lat, location.lon, location.timeZone) ?? undefined);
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
 * An instant, "now" by default, in the place's local wall-clock, encoded so
 * that the `opening_hours` library — which reads a Date's *local* fields
 * (getHours/getDay) — sees the place's time rather than the server's.
 *
 * The server runs in UTC, but we don't rely on that: the returned Date's local
 * fields equal the place's wall-clock regardless of the runtime timezone,
 * because we add back the runtime's own offset. All downstream Dates the
 * library derives from this value (next-change, intervals) stay in the same
 * frame, so `fmt()` and day comparisons remain internally consistent.
 *
 * Falls back to the real instant when the timezone can't be resolved.
 */
function placeNow(timeZone: string | undefined, real = new Date()): Date {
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
const DAY_MINUTES = 24 * 60;

const SUN_TIME = /\b(?:dawn|sunrise|sunset|dusk)\b/i;

interface SunPosition {
  lat: string;
  lon: string;
}

/**
 * Where the library should compute the sun's times for hours that name them.
 * It reads them off the server's clock, while every other time here is the
 * place's wall clock (see `placeNow`). The sun moves 15° an hour, so a
 * longitude shifted by the difference between the two clocks puts the times on
 * the place's clock. That difference is today's: in the week of a clock change
 * the days after it are an hour off.
 *
 * A tenth of a degree is less than a minute of sunlight, and lets neighbouring
 * places share a schedule.
 */
function sunPosition(
  raw: string,
  location: LocationContext | undefined,
  timeZone: string | undefined,
): SunPosition | undefined {
  if (!location || !timeZone || !SUN_TIME.test(raw)) return undefined;
  const aheadMinutes = Math.round((placeNow(timeZone).getTime() - Date.now()) / MINUTE_MS);
  return {
    lat: location.lat.toFixed(1),
    lon: (location.lon - aheadMinutes / 4).toFixed(1),
  };
}

/** "17:00+" and "12:00-18:00+", with a start that follows in the same list; else a quoted note. */
const OPEN_ENDS =
  /["“„][^"“„”]*["“”]|(?<![\d:])(?<![\p{Pd}−]\s*)(?:(\d{1,2}:\d{2})\s*[\p{Pd}−]\s*)?(\d{1,2}:\d{2})\s*\+(?=(?:\s*,\s*(\d{1,2}:\d{2}))?)/gu;

const minutesOf = (time: string) => Number(time.split(":")[0]) * 60 + Number(time.split(":")[1]);

const clockTime = (minutes: number) =>
  [Math.floor(minutes / 60), minutes % 60].map((part) => String(part).padStart(2, "0")).join(":");

/**
 * Hours with an open end, once until a likely closing time (`assumed`) and once
 * only as far as they are stated. A time that is open in the first and not in
 * the second is past the last closing time anyone knows.
 *
 * The library guesses closing times too. It reports those hours as unknown or,
 * next to other hours, as closed, and drops them for a rule with a fallback.
 */
function splitOpenEnds(raw: string): { assumed: string; stated: string } {
  const read = (span: (from: number, last: number, until: number) => string) =>
    raw.replace(OPEN_ENDS, (match, start?: string, end?: string, next?: string) => {
      if (!end) return match;
      let last = minutesOf(end);
      const from = start ? minutesOf(start) : last;
      if (start && last <= from) last += DAY_MINUTES;
      // Until midnight; in the evening until 03:00, at least four more hours.
      let until = last < 17 * 60 ? DAY_MINUTES : Math.max(27 * 60, last + 4 * 60);
      // The next hours start on their own, so a minute stays between them.
      if (next && minutesOf(next) >= (start ? last : last + 1)) {
        until = Math.min(until, minutesOf(next) - 1);
      }
      return span(from, last, Math.max(last, Math.min(until, from + DAY_MINUTES)));
    });
  const range = (from: number, to: number) => `${clockTime(from)}-${clockTime(to)}`;
  return {
    assumed: read((from, _, until) => range(from, until)),
    stated: read((from, last, until) => {
      if (last > from) return range(from, last);
      // Without a closing time, a minute that ends at the opening keeps the
      // rule valid. A place open from midnight is open all day.
      return from === 0 ? range(from, until) : range(from - 1, from);
    }),
  };
}

/** The mapper's note. The library also puts the holiday's name or its own remarks there. */
const noteIn = (raw: string, comment: string | undefined) =>
  comment && raw.includes(comment) ? comment : undefined;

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
  /** For open ends, the hours only as far as they are stated (see `splitOpenEnds`). */
  stated?: opening_hours;
  status?: { minute: number; value: OpeningHoursStatus };
  week?: { hour: number; bitmap: string };
}

type EvaluableSchedule = Schedule & { hours: opening_hours };

// A parsed schedule holds about 30 KB.
const schedules = new LRUCache<string, Schedule>({ max: 500 });

function scheduleFor(raw: string, location: LocationContext | undefined): Schedule {
  const timeZone = timeZoneOf(location);
  const sun = sunPosition(raw, location, timeZone);
  const key = JSON.stringify([
    raw,
    timeZone,
    location?.countryCode,
    location?.state,
    sun?.lat,
    sun?.lon,
  ]);
  let schedule = schedules.get(key);
  if (!schedule) {
    let hours: opening_hours | undefined;
    let stated: opening_hours | undefined;
    try {
      const place = buildNominatim(location, sun);
      const split = splitOpenEnds(raw);
      hours = new opening_hours(split.assumed, place);
      if (split.stated !== split.assumed) stated = new opening_hours(split.stated, place);
    } catch {
      // Malformed syntax, or a selector we can't resolve here (a `PH` rule
      // needs a country code we may not have).
    }
    schedule = { raw, timeZone, hours, stated };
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

const DAY_MS = 86_400_000;

interface Span extends Pick<OpeningInterval, "openEnd" | "unknown"> {
  start: Date;
  end: Date;
}

/** The spans between two instants in which the place is or may be open. */
function spansBetween({ hours, stated, raw }: EvaluableSchedule, from: Date, to: Date): Span[] {
  return hours.getOpenIntervals(from, to).flatMap(([start, end, isUnknown, comment]): Span[] => {
    const unknown = isUnknown ? { comment: noteIn(raw, comment) } : undefined;
    if (!stated) return [{ start, end, unknown }];
    const spans: Span[] = [];
    for (let at = start; at < end; ) {
      const [statedOpen, , statedUnknown] = stated.getStatePair(at);
      const change = stated.getNextChange(at, end) ?? end;
      if (isUnknown ? statedUnknown : statedOpen) {
        spans.push({ start: at, end: change, openEnd: change < end || undefined, unknown });
      } else if (at === start) {
        spans.push({ start, end: start, openEnd: true, unknown });
      }
      at = change;
    }
    return spans;
  });
}

const isWholeDay = ({ from, to }: OpeningInterval) => from === "00:00" && to === "24:00";

/**
 * Builds a 7-day schedule starting from today using the library's interval API.
 * Spans stay as wall-clock strings — the client turns them into text.
 */
function buildWeekSchedule(schedule: EvaluableSchedule, now: Date): DaySchedule[] {
  const midnight = (offset: number) =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
  const spans = spansBetween(schedule, midnight(-1), midnight(8));

  return Array.from({ length: 7 }, (_, i) => {
    const dayStart = midnight(i);
    const dayEnd = midnight(i + 1);
    const intervals = spans.flatMap(({ start, end, openEnd, unknown }): OpeningInterval[] => {
      if (end.getTime() - start.getTime() >= DAY_MS) {
        if (start >= dayEnd || end <= dayStart) return [];
        // Days "by appointment" have no hours of their own.
        if (unknown) return [{ from: "00:00", to: "24:00", unknown }];
        // Open through whole days: each day lists its own part.
        return [
          {
            from: start < dayStart ? "00:00" : fmt(start),
            to: end >= dayEnd ? "24:00" : fmt(end),
          },
        ];
      }
      // A night that ends after midnight belongs to the day it starts on.
      if (start < dayStart || start >= dayEnd) return [];
      return [
        {
          from: fmt(start),
          to: end.getTime() === dayEnd.getTime() ? "24:00" : fmt(end),
          ...(openEnd && { openEnd }),
          ...(unknown && { unknown }),
        },
      ];
    });
    const definite = intervals.filter((interval) => !interval.unknown);
    return {
      weekday: dayStart.getDay(),
      // Beside definite hours, leave out the rest of the day of a rule like
      // `|| "by appointment"`.
      intervals: intervals.filter(
        (interval) =>
          !interval.unknown ||
          definite.length === 0 ||
          !(
            isWholeDay(interval) ||
            definite.some(({ from, to }) => from === interval.to || to === interval.from)
          ),
      ),
      isToday: i === 0,
    };
  });
}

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
    if (hours) value = evaluateStatus({ ...schedule, hours }, now);
  } catch {
    // A failed interval or next-change calculation need not invalidate
    // every independently evaluated hour in the forward week.
  }
  schedule.status = { minute, value };
  return value;
}

function evaluateStatus(schedule: EvaluableSchedule, now: Date): OpeningHoursStatus {
  const { hours, stated, raw } = schedule;
  const [isOpen, , isUnknown, remark] = hours.getStatePair(now);
  const weekSchedule = buildWeekSchedule(schedule, now);
  const isWeekStable = hours.isWeekStable();

  // When the current state is unknown (ambiguous hours like "by appointment",
  // cinema showtimes, etc.), don't state a definitive "Open" or "Closed"
  if (isUnknown) {
    const comment = noteIn(raw, remark);
    return {
      isOpen: false,
      isUnknown: true,
      text: comment ?? raw,
      // The rest of the week can still have hours.
      weekSchedule: weekSchedule.some(({ intervals }) =>
        intervals.some((interval) => !interval.unknown || !isWholeDay(interval)),
      )
        ? weekSchedule
        : undefined,
      comment,
      isWeekStable,
    };
  }

  let comment = remark;
  // Absent when nothing changes within a year: always open, or always closed.
  let nextChange: Date | undefined;
  let openEnd = false;
  if (isOpen && stated && !stated.getState(now)) {
    openEnd = true;
  } else {
    nextChange = nextChangeWithin(hours, now);
    if (isOpen && stated) {
      const closing = nextChangeWithin(stated, now);
      openEnd = closing !== undefined && (!nextChange || closing < nextChange);
      if (openEnd) nextChange = closing;
    } else if (!isOpen && nextChange) {
      const [, , opensUnknown, nextRemark] = hours.getStatePair(nextChange);
      if (opensUnknown) {
        const note = noteIn(raw, nextRemark);
        // "Opens Tuesday at 14:00 (by appointment)", but no promise without the
        // note or for a whole day.
        if (note && fmt(nextChange) !== "00:00") comment = note;
        else nextChange = undefined;
      }
    }
  }
  return {
    isOpen,
    nextChange: nextChange && describeChange(nextChange, now, isOpen),
    ...(openEnd && { openEnd }),
    weekSchedule,
    comment,
    isWeekStable,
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
 * Whether a place stays open from one instant until another in its own local
 * time: false when it is closed at any point in between, undefined without
 * hours or when they cannot be stated for part of that time.
 */
export function isOpenThroughout(
  raw: string | undefined,
  from: Date,
  until: Date,
  location?: LocationContext,
): boolean | undefined {
  if (!raw) return undefined;
  const { hours, timeZone } = scheduleFor(raw, location);
  if (!hours) return undefined;
  try {
    const end = placeNow(timeZone, until);
    let openUntil = placeNow(timeZone, from);
    const lasts = until.getTime() - from.getTime();
    // The place's clock is changed in between: each side on its own, down to the second it happens.
    if (Math.abs(end.getTime() - openUntil.getTime() - lasts) >= MINUTE_MS) {
      if (lasts < 2_000) return true;
      const middle = new Date(from.getTime() + lasts / 2);
      const halves = [
        isOpenThroughout(raw, from, middle, location),
        isOpenThroughout(raw, middle, until, location),
      ];
      return halves.includes(false) ? false : halves.includes(undefined) ? undefined : true;
    }
    let unknown = false;
    for (const [start, stop, isUnknown] of hours.getOpenIntervals(openUntil, end)) {
      if (start > openUntil) return false;
      openUntil = stop;
      unknown ||= isUnknown;
    }
    if (openUntil < end) return false;
    return unknown ? undefined : true;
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
    isAlwaysOpen: status.isOpen && !status.nextChange && !status.openEnd,
    weekBitmap: weekBitmapAt(schedule, now),
  };
}
