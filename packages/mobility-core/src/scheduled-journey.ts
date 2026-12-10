import type { LiveTransitVehicle, ScheduledJourneyRef } from "./types/transit";

/**
 * A NeTEx ServiceJourney id (`VYG:ServiceJourney:2273_764892-R`). The codespace
 * prefix makes it unique across operators and feeds, so the same id from two
 * sources names the same scheduled journey.
 */
const SERVICE_JOURNEY_ID = /^[A-Z0-9]{3}:ServiceJourney:\S+$/;
const OPERATING_DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

/** The reference for a ServiceJourney id and its operating day, or undefined for any other id. */
export function serviceJourneyRef(
  id: string | null | undefined,
  operatingDay?: string | null,
): ScheduledJourneyRef | undefined {
  if (!id || !SERVICE_JOURNEY_ID.test(id)) return undefined;
  return operatingDay && OPERATING_DAY.test(operatingDay) ? { id, operatingDay } : { id };
}

/**
 * The ServiceJourney a MOTIS trip id (`YYYYMMDD_HH:MM_<feed tag>_<GTFS trip id>`,
 * without the OpenMapX instance prefix) names, when its GTFS trip id is one.
 * The feed tag is not parsed: tags are operator-chosen and may hold `_`, while
 * a ServiceJourney id is recognized by its own shape.
 */
export function motisScheduledJourney(tripId: string): ScheduledJourneyRef | undefined {
  const match = /^(\d{4})(\d{2})(\d{2})_\d{2}:\d{2}_(.+)$/.exec(tripId);
  if (!match) return undefined;
  const rest = match[4] ?? "";
  const marker = rest.indexOf(":ServiceJourney:");
  if (marker < 4 || rest[marker - 4] !== "_") return undefined;
  return serviceJourneyRef(rest.slice(marker - 3), `${match[1]}-${match[2]}-${match[3]}`);
}

/**
 * Whether two references name the same journey run. MOTIS dates a trip by its
 * first departure (which can fall on the next calendar day, or the previous
 * one in UTC), Entur by its operating day, so the days may differ by one. A
 * ServiceJourney runs at most once a day, so a run a day apart is never in
 * service at the same time as this one.
 */
export function sameScheduledJourney(a: ScheduledJourneyRef, b: ScheduledJourneyRef): boolean {
  if (a.id !== b.id) return false;
  if (!a.operatingDay || !b.operatingDay) return true;
  return Math.abs(Date.parse(a.operatingDay) - Date.parse(b.operatingDay)) <= DAY_MS;
}

/** The journeys of the vehicles a feed observed, keyed by ServiceJourney id. */
export function observedJourneys(
  vehicles: readonly LiveTransitVehicle[],
): Map<string, ScheduledJourneyRef[]> {
  const byId = new Map<string, ScheduledJourneyRef[]>();
  for (const vehicle of vehicles) {
    const ref = vehicle.positionKind === "observed" ? vehicle.scheduledJourney : undefined;
    if (!ref) continue;
    byId.set(ref.id, [...(byId.get(ref.id) ?? []), ref]);
  }
  return byId;
}
