import {
  type DirectionsState,
  isoWithOffsetInZone,
  timeZoneAt,
  tzOffsetMinutes,
  useDebounce,
  useDirectionsStore,
  viewerTimeZone,
  type Waypoint,
  zonedWallClockToInstant,
} from "@openmapx/core";
import { useMemo } from "react";

/**
 * A trip's time is read on the clock where it applies: at the start when
 * departing, at the destination when arriving. An unset stop keeps the viewer's
 * clock until it is chosen.
 */
export interface TripClockZones {
  depart: string;
  arrive: string;
}

interface Position {
  lat: number;
  lng: number;
}

function zoneAt(position: Position | null | undefined): string {
  const zone = position && timeZoneAt(position.lat, position.lng);
  // The boundary data can name a zone the platform does not know.
  return zone && tzOffsetMinutes(new Date(), zone) !== null ? zone : viewerTimeZone();
}

function positionOf(stop: Waypoint | undefined): Position | null {
  return stop?.coords ? { lat: stop.coords[1], lng: stop.coords[0] } : null;
}

/** Where an opened connection starts: it does not replace the stops in the panel. */
function openedTripStart({
  transitSelection,
  transitItineraries,
}: Pick<DirectionsState, "transitSelection" | "transitItineraries">): Position | undefined {
  return transitSelection ? transitItineraries[0]?.legs[0]?.from : undefined;
}

function tripClockZones(waypoints: Waypoint[], openedStart: Position | undefined): TripClockZones {
  return {
    depart: zoneAt(openedStart ?? positionOf(waypoints[0])),
    arrive: zoneAt(positionOf(waypoints.at(-1))),
  };
}

export function useTripClockZones(waypoints: Waypoint[]): TripClockZones {
  const openedStart = useDirectionsStore(openedTripStart);
  return useMemo(() => tripClockZones(waypoints, openedStart), [waypoints, openedStart]);
}

/** The `YYYY-MM-DDTHH:mm` a clock in `timeZone` shows at an instant. */
export function wallClockAt(at: Date, timeZone: string): string {
  return isoWithOffsetInZone(at, timeZone).slice(0, 16);
}

/** The instant at which a clock in `to` shows what one in `from` shows at `at`. */
function onClock<T>(at: T, from: string, to: string): T | Date {
  if (from === to || !(at instanceof Date)) return at;
  const moved = zonedWallClockToInstant(to, wallClockAt(at, from));
  return moved ? new Date(moved.getTime() + (at.getTime() % 60_000)) : at;
}

/**
 * A chosen transit time, settled before it is searched for. Only the time
 * waits: a new stop moves the clock at once, so the first search from it
 * already asks for the right moment.
 */
export function useSettledTripTime<T>(value: T, timeZone: string, delay: number): T | Date {
  const chosen = useMemo(() => ({ value, timeZone }), [value, timeZone]);
  const settled = useDebounce(chosen, delay);
  return useMemo(() => onClock(settled.value, settled.timeZone, timeZone), [settled, timeZone]);
}

/**
 * The store holds a transit time as an instant, as links and saved trips do.
 * Someone who chose 09:00 and then another start still means 09:00 there, so a
 * stop on another clock moves the instant. This outlives the panel, because
 * stops also change while another panel covers it.
 */
useDirectionsStore.subscribe((state, previous) => {
  if (
    state.waypoints === previous.waypoints &&
    state.transitSelection === previous.transitSelection
  )
    return;
  const { transitDepartureTime: departure, transitArrivalTime: arrival } = state;
  // A time set together with the stops, as by a link, is already the right moment.
  const keepsDeparture = departure instanceof Date && departure === previous.transitDepartureTime;
  const keepsArrival = arrival !== null && arrival === previous.transitArrivalTime;
  if (!keepsDeparture && !keepsArrival) return;
  const from = tripClockZones(previous.waypoints, openedTripStart(previous));
  const to = tripClockZones(state.waypoints, openedTripStart(state));
  if (keepsDeparture) {
    const moved = onClock(departure, from.depart, to.depart);
    if (moved.getTime() !== departure.getTime()) state.setTransitDepartureTime(moved);
  }
  if (keepsArrival) {
    const moved = onClock(arrival, from.arrive, to.arrive);
    if (moved.getTime() !== arrival.getTime()) state.setTransitArrivalTime(moved);
  }
});
