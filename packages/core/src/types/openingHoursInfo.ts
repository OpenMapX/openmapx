// Pure-type module — kept separate from `../opening-hours/openingHours.ts` so the
// LGPL-3 `opening_hours` runtime never enters the dependency graph of any
// browser bundle. Server code that needs the builder imports from
// `../opening-hours/openingHours`; client/shared code only references the types here.

/**
 * A span the place is open, as local wall-clock "HH:MM". `to` may be "24:00"
 * to mean end-of-day, and one earlier than `from` is on the next day. Rendered
 * client-side so the user's 12h/24h preference and locale apply.
 */
export interface OpeningInterval {
  from: string;
  to: string;
  /**
   * The place may close later than `to`, as in "12:00-18:00+". Hours without
   * any closing time, as in "17:00+", have `to` equal to `from`.
   */
  openEnd?: true;
  /** Set when the place may be closed after all, with the note on it, like "by appointment". */
  unknown?: { comment?: string };
}

export interface DaySchedule {
  /** 0 = Sunday … 6 = Saturday. */
  weekday: number;
  /** Open spans for the day; empty means closed all day. */
  intervals: OpeningInterval[];
  isToday: boolean;
}

/**
 * The upcoming open/closed flip. `day` is relative to the place's own today so
 * the client can pick between "at 17:00", "tomorrow at 17:00" and naming the
 * weekday, without re-deriving the place's calendar. `day` counts calendar days
 * in the place's time zone, and changes a week or more away also carry `date`
 * because a weekday name alone would read as the coming one.
 */
export interface OpeningHoursChange {
  kind: "opens" | "closes";
  /** Local wall-clock "HH:MM". */
  at: string;
  /** 0 = Sunday … 6 = Saturday. */
  weekday: number;
  day: "today" | "tomorrow" | "other";
  /**
   * Place-local calendar date "YYYY-MM-DD" of the change. Present only when it
   * is seven or more days away, where the weekday alone is ambiguous.
   */
  date?: string;
}

/**
 * Current status as data, never as prose. Every user-facing string is built in
 * the client from these fields (see `useOpeningHoursText` in the web app) so
 * the panel follows the active locale and the Settings time-format preference.
 */
export interface OpeningHoursStatus {
  isOpen: boolean;
  /**
   * Absent when nothing changes within a year — i.e. always open or always
   * closed — and when the closing time is not known (see `openEnd`).
   */
  nextChange?: OpeningHoursChange;
  /** Open now and may close later than `nextChange`, or at a time nobody knows without one. */
  openEnd?: true;
  /** Per-day schedule starting from today, used for the expandable hours row. */
  weekSchedule?: DaySchedule[];
  /** Comment from the opening_hours value, e.g. "by appointment" or a holiday name. */
  comment?: string;
  /** True if the schedule is the same every week (no seasonal or date-specific rules). */
  isWeekStable?: boolean;
  /**
   * True when the hours can't be stated definitively — ambiguous values like
   * "by appointment", or a value we failed to evaluate at all. Show `text`
   * rather than an open/closed verdict. `weekSchedule` is then set if the
   * week has hours to list.
   */
  isUnknown?: boolean;
  /** Free text for the `isUnknown` case: the comment, else the raw OSM value. */
  text?: string;
}

export interface LocationContext {
  lat: number;
  lon: number;
  /** The zone the source states; without a known one the coordinates decide. */
  timeZone?: string;
  countryCode?: string;
  /** ISO 3166-2 code, or its name in the holiday data of `opening_hours`. */
  state?: string;
}

/**
 * Server-precomputed opening-hours data attached to API responses so the web
 * client can render and filter without bundling the LGPL `opening_hours`
 * library. Always built on the server — see `buildOpeningHoursInfo` in
 * `../opening-hours/openingHours.ts`.
 */
export interface OpeningHoursInfo {
  /**
   * Calculation expiry only; never an upstream observation or check date. It
   * is on the server's clock: clients compare it with `serverNow()`.
   */
  validUntil?: string;
  /** Current status as structured data. Null when there is no raw value. */
  status: OpeningHoursStatus | null;
  /** True iff the place is open 24/7 (no upcoming state change). */
  isAlwaysOpen: boolean;
  /**
   * 7×24 bitmap of open hours starting at Sunday 00:00 of the week containing
   * `now`, encoded as 42 hex chars (168 bits, MSB-first within each byte).
   * Used by the client "open at <day, hour>" filter as a pure lookup.
   * Empty string if the schedule could not be computed.
   */
  weekBitmap: string;
}
