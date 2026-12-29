import {
  localDateInZone,
  timeZoneAt,
  tzDiffMinutes,
  tzOffsetLabel,
  viewerTimeZone,
} from "@openmapx/core";
import type { TripLeg, VehicleJourneyStop } from "@openmapx/mobility-core/transit";

export interface TransitTime {
  scheduledAt?: string;
  expectedAt?: string;
}

type StopTime = Pick<
  VehicleJourneyStop,
  "scheduledDeparture" | "expectedDeparture" | "scheduledArrival" | "expectedArrival"
>;
export type TransitTimeEvent = "departure" | "arrival";

function parseTimestamp(value?: string): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function validTime(value?: string): string | undefined {
  return parseTimestamp(value) !== undefined ? value : undefined;
}

/** Compare the minute boundaries used by the displayed clocks, including midnight. */
export function transitDelayMinutes(time: TransitTime): number | undefined {
  const scheduledMs = parseTimestamp(time.scheduledAt);
  const expectedMs = parseTimestamp(time.expectedAt);
  if (scheduledMs === undefined || expectedMs === undefined) return undefined;
  return Math.floor(expectedMs / 60_000) - Math.floor(scheduledMs / 60_000);
}

/** Keep arrival and departure evidence paired, especially at stops with dwell time. */
export function stopTransitTime(
  stop: StopTime,
  event: TransitTimeEvent = "departure",
): TransitTime {
  const departureScheduled = event === "departure" ? validTime(stop.scheduledDeparture) : undefined;
  if (departureScheduled !== undefined) {
    return {
      scheduledAt: departureScheduled,
      expectedAt: validTime(stop.expectedDeparture),
    };
  }
  return {
    scheduledAt: validTime(stop.scheduledArrival),
    expectedAt: validTime(stop.expectedArrival),
  };
}

/** The selected leg owns its endpoints. Captured stops only fill an invalid endpoint. */
export function legTransitTime(
  leg: Pick<
    TripLeg,
    "startTime" | "endTime" | "scheduledStartTime" | "scheduledEndTime" | "realtime"
  >,
  event: TransitTimeEvent = "departure",
  capturedStop?: StopTime,
): TransitTime {
  const effective = event === "departure" ? leg.startTime : leg.endTime;
  const effectiveMs = parseTimestamp(effective);
  if (effectiveMs === undefined || !effective) {
    return capturedStop ? stopTransitTime(capturedStop, event) : {};
  }
  const scheduledAt = event === "departure" ? leg.scheduledStartTime : leg.scheduledEndTime;
  const scheduledMs = parseTimestamp(scheduledAt);
  if (scheduledMs === undefined || !scheduledAt) {
    return leg.realtime ? { expectedAt: effective } : { scheduledAt: effective };
  }
  return {
    scheduledAt,
    expectedAt: leg.realtime || effectiveMs !== scheduledMs ? effective : undefined,
  };
}

/** Where a timetable event happens; sources cannot always place a stop. */
export interface TransitClockLocation {
  lat?: number | null;
  lng?: number | null;
}

export interface TransitClockZone {
  /** The stop's zone, when the platform recognises it. */
  timeZone?: string;
  /** The stop's UTC offset at that instant, e.g. "UTC+9". */
  offsetLabel?: string;
  /** Whether the stop's clock then differs from the viewer's, so it needs labelling. */
  foreign?: boolean;
}

/**
 * The wall clock a stop's timetable reads in: the stop's own zone, labelled with
 * its offset when the viewer keeps a different clock. Timetables are published
 * in local time, and the trip summary already renders its start and end this
 * way, so boards and timelines must agree with it. An unplaced stop or a zone
 * id the platform does not recognise falls back to the viewer's clock.
 */
export function transitClockZone(
  location: TransitClockLocation | null | undefined,
  at: string | number | undefined,
  viewerZone?: string,
): TransitClockZone {
  const lat = location?.lat;
  const lng = location?.lng;
  if (typeof lat !== "number" || typeof lng !== "number") return {};
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return {};
  const zone = timeZoneAt(lat, lng);
  if (!zone) return {};
  const instant = validInstant(at) ?? new Date();
  // tzOffsetLabel doubles as the validity check: formatting with a zone id the
  // platform does not know throws instead of degrading.
  const label = tzOffsetLabel(instant, zone);
  if (!label) return {};
  const foreign = Boolean(tzDiffMinutes(instant, viewerZone ?? viewerTimeZone(), zone));
  return { timeZone: zone, offsetLabel: label, foreign };
}

function validInstant(at: string | number | undefined): Date | undefined {
  if (at === undefined || at === "") return undefined;
  const instant = new Date(at);
  return Number.isFinite(instant.getTime()) ? instant : undefined;
}

const DAY_MS = 86_400_000;
const MAX_FORMATTER_CACHE_SIZE = 256;

let relativeDayConstructor = Intl.RelativeTimeFormat;
let otherDayConstructor = Intl.DateTimeFormat;
const relativeDayFormatters = new Map<string, Intl.RelativeTimeFormat>();
const otherDayFormatters = new Map<string, Intl.DateTimeFormat>();

function getRelativeDayFormatter(locale: string): Intl.RelativeTimeFormat {
  if (relativeDayConstructor !== Intl.RelativeTimeFormat) {
    relativeDayFormatters.clear();
    relativeDayConstructor = Intl.RelativeTimeFormat;
  }
  const cached = relativeDayFormatters.get(locale);
  if (cached) {
    relativeDayFormatters.delete(locale);
    relativeDayFormatters.set(locale, cached);
    return cached;
  }
  const formatter = new relativeDayConstructor(locale, { numeric: "auto" });
  if (relativeDayFormatters.size >= MAX_FORMATTER_CACHE_SIZE) {
    const oldest = relativeDayFormatters.keys().next().value;
    if (oldest !== undefined) relativeDayFormatters.delete(oldest);
  }
  relativeDayFormatters.set(locale, formatter);
  return formatter;
}

function getOtherDayFormatter(locale: string, timeZone: string): Intl.DateTimeFormat {
  const key = `${locale}\0${timeZone}`;
  if (otherDayConstructor !== Intl.DateTimeFormat) {
    otherDayFormatters.clear();
    otherDayConstructor = Intl.DateTimeFormat;
  }
  const cached = otherDayFormatters.get(key);
  if (cached) {
    otherDayFormatters.delete(key);
    otherDayFormatters.set(key, cached);
    return cached;
  }
  const formatter = new otherDayConstructor(locale, {
    weekday: "short",
    day: "numeric",
    month: "short",
    timeZone,
  });
  if (otherDayFormatters.size >= MAX_FORMATTER_CACHE_SIZE) {
    const oldest = otherDayFormatters.keys().next().value;
    if (oldest !== undefined) otherDayFormatters.delete(oldest);
  }
  otherDayFormatters.set(key, formatter);
  return formatter;
}

/**
 * The day of a time that is not today in the given zone: "tomorrow" or
 * "yesterday", otherwise "Sat, Dec 26". A clock time on its own reads as today's.
 */
export function otherDayText(
  at: string | number,
  {
    locale,
    now = Date.now(),
    timeZone = viewerTimeZone(),
  }: { locale: string; now?: number; timeZone?: string },
): string | undefined {
  const instant = validInstant(at);
  if (!instant) return undefined;
  const dayNumber = (date: Date) => Date.parse(localDateInZone(date, timeZone)) / DAY_MS;
  const days = dayNumber(instant) - dayNumber(new Date(now));
  if (days === 0) return undefined;
  if (Math.abs(days) === 1) return getRelativeDayFormatter(locale).format(days, "day");
  return getOtherDayFormatter(locale, timeZone).format(instant);
}

type ClockFormatter = (value: string | number | Date, options?: { timeZone?: string }) => string;

/**
 * A single timetable time as text, read in the stop's clock and followed by its
 * offset when the viewer keeps another one ("17:44 UTC+9").
 */
export function transitClockText(
  format: ClockFormatter,
  at: string | number,
  location: TransitClockLocation | null | undefined,
): string {
  const { timeZone, offsetLabel, foreign } = transitClockZone(location, at);
  const time = format(at, timeZone ? { timeZone } : undefined);
  return foreign && offsetLabel ? `${time} ${offsetLabel}` : time;
}
