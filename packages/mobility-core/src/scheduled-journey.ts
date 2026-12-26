import { haversineMeters } from "./geo";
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

/**
 * Categories of long-distance and international trains, whose public name is
 * the category, a space and the train number (`ICE 204`, `EC 151`). Without
 * the space a name can be a line: SBB's `IC6` is a line, not train 6.
 * Regional and suburban names (`RE5`, `S1`) name a line too, so none of them
 * is read as a train number.
 */
const LONG_DISTANCE_NAME = /^(?:ICE|IC|EC|ECE|EIC|EN|NJ|RJ|RJX|TGV|FLX|ES|EST|D) +0*(\d{1,6})$/u;
/** A line name followed by the run's operating number, as DELFI names regional trains: `RB10 (25055)`. */
const LINE_WITH_NUMBER = /^\S.*\(0*(\d{1,6})\)$/u;

/**
 * The train number a rail run's public name carries: the number of a
 * long-distance name, or the parenthesized number after a line. Undefined for
 * a name that carries none, such as a bare line name.
 */
export function trainNumberOf(name: string | null | undefined): string | undefined {
  const text = name?.trim();
  if (!text) return undefined;
  return (LONG_DISTANCE_NAME.exec(text) ?? LINE_WITH_NUMBER.exec(text))?.[1];
}

/**
 * The train number of a MOTIS trip, read from its route name, only for trips
 * of the German DELFI feed (`YYYYMMDD_HH:MM_de-DELFI_…`, without the OpenMapX
 * instance prefix). DELFI names German trains by their public train number,
 * the numbering DB RIS reports; other feeds name lines and runs their own way.
 */
export function motisTrainNumber(tripId: string, routeName: string | null | undefined) {
  return /^\d{8}_\d{2}:\d{2}_de-DELFI_/u.test(tripId) ? trainNumberOf(routeName) : undefined;
}

/**
 * How far apart two reports of one train may be. A schedule estimate trails
 * or leads a delayed train, so the radius is generous; train numbers are
 * unique within the German network for the day, so two trains with one number
 * are never this close.
 */
export const SAME_TRAIN_RADIUS_M = 30_000;

/** Whether two rail vehicles report the same run: one train number, close together. */
export function sameTrain(a: LiveTransitVehicle, b: LiveTransitVehicle): boolean {
  return (
    a.mode === "rail" &&
    b.mode === "rail" &&
    a.trainNumber !== undefined &&
    a.trainNumber === b.trainNumber &&
    haversineMeters(a.lat, a.lng, b.lat, b.lng) <= SAME_TRAIN_RADIUS_M
  );
}
