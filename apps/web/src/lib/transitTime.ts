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

function validTime(value?: string): string | undefined {
  return value && Number.isFinite(Date.parse(value)) ? value : undefined;
}

/** Compare the minute boundaries used by the displayed clocks, including midnight. */
export function transitDelayMinutes(time: TransitTime): number | undefined {
  const scheduled = validTime(time.scheduledAt);
  const expected = validTime(time.expectedAt);
  if (!scheduled || !expected) return undefined;
  return Math.floor(Date.parse(expected) / 60_000) - Math.floor(Date.parse(scheduled) / 60_000);
}

/** Keep arrival and departure evidence paired, especially at stops with dwell time. */
export function stopTransitTime(
  stop: StopTime,
  event: TransitTimeEvent = "departure",
): TransitTime {
  const departure = event === "departure" && !!validTime(stop.scheduledDeparture);
  return {
    scheduledAt: validTime(departure ? stop.scheduledDeparture : stop.scheduledArrival),
    expectedAt: validTime(departure ? stop.expectedDeparture : stop.expectedArrival),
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
  const effective = validTime(event === "departure" ? leg.startTime : leg.endTime);
  if (!effective) return capturedStop ? stopTransitTime(capturedStop, event) : {};
  const scheduledAt = validTime(
    event === "departure" ? leg.scheduledStartTime : leg.scheduledEndTime,
  );
  if (!scheduledAt) return leg.realtime ? { expectedAt: effective } : { scheduledAt: effective };
  return {
    scheduledAt,
    expectedAt:
      leg.realtime || Date.parse(effective) !== Date.parse(scheduledAt) ? effective : undefined,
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
  if (Math.abs(days) === 1)
    return new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(days, "day");
  return new Intl.DateTimeFormat(locale, {
    weekday: "short",
    day: "numeric",
    month: "short",
    timeZone,
  }).format(instant);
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
