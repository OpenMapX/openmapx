import { latLngOrNull } from "@openmapx/core/coordinates";
import { decodePolyline } from "@openmapx/mobility-core/polyline";
import type {
  TripItinerary,
  TripLeg,
  VehicleJourney,
  VehicleJourneyStop,
} from "@openmapx/mobility-core/transit";
import {
  legArrivalDelaySeconds,
  legDepartureDelaySeconds,
} from "@openmapx/mobility-core/transit-delay";
import {
  OtpError,
  type OtpPlanQuery,
  type OtpTripStopsQuery,
  otpRouteColor,
  otpTransportMode,
} from "@openmapx/otp-client";
import { z } from "zod";

type Itinerary = NonNullable<
  NonNullable<NonNullable<OtpPlanQuery["planConnection"]>["edges"]>[number]
>["node"];
type Leg = NonNullable<Itinerary["legs"][number]>;
type Trip = NonNullable<OtpTripStopsQuery["trip"]>;
type StopCall = NonNullable<Trip["onServiceDate"]>["stopCalls"][number];
/**
 * Qualify an OTP GTFS id with this provider's prefix, like every other transit
 * id, so a follow-up lookup is routed to this provider and never to one whose
 * prefix happens to match the feed id.
 */
function otpId(gtfsId: string | null | undefined): string | undefined {
  return gtfsId ? `otp:${gtfsId}` : undefined;
}

/** Navigation refuses to start a trip with a longer trip id. */
const MAX_RIDE_ID_LENGTH = 128;

/** The trip and its service day in an id from {@link rideId}; null for any other id. */
export function parseRideId(id: string): { trip: string; date: string } | null {
  const [, date, trip] = /^otp:([^|]+)\|([^:]+:.+)$/s.exec(id) ?? [];
  if (!date || !trip || id.length > MAX_RIDE_ID_LENGTH || !z.iso.date().safeParse(date).success)
    return null;
  return { trip, date };
}

/**
 * A GTFS trip runs on many days, so the id of a ride also names the service
 * day, which for a night bus is the day before: `otp:2026-10-24|feed:trip`.
 */
function rideId(leg: Leg): string | undefined {
  const dated = `otp:${leg.tripOnServiceDate?.serviceDate}|${leg.trip?.gtfsId}`;
  return parseRideId(dated) ? dated : otpId(leg.trip?.gtfsId);
}

const knownModes = new Set([
  "BUS",
  "COACH",
  "TROLLEYBUS",
  "RAIL",
  "SUBWAY",
  "TRAM",
  "FERRY",
  "GONDOLA",
  "FUNICULAR",
  "CABLE_CAR",
  "MONORAIL",
  "WALK",
]);
function iso(value: string | null): string {
  if (!value || !Number.isFinite(Date.parse(value))) throw new OtpError("payload");
  return new Date(value).toISOString();
}
function nonnegative(value: number | null): number {
  if (value === null || !Number.isFinite(value) || value < 0) throw new OtpError("payload");
  return value;
}
function place(value: Leg["from"]): TripLeg["from"] {
  if (
    !Number.isFinite(value.lat) ||
    Math.abs(value.lat) > 90 ||
    !Number.isFinite(value.lon) ||
    Math.abs(value.lon) > 180
  )
    throw new OtpError("payload");
  return {
    name: value.name ?? "",
    lat: value.lat,
    lng: value.lon,
    stopId: otpId(value.stop?.gtfsId),
  };
}
function geometry(encoded: string | null | undefined): TripLeg["geometry"] {
  if (encoded === null || encoded === undefined || encoded === "")
    return { type: "LineString", coordinates: [] };
  // The shared decoder assumes valid input. Require terminated latitude/longitude
  // pairs and bounded components before letting it decode an untrusted polyline.
  let index = 0;
  while (index < encoded.length) {
    for (let component = 0; component < 2; component++) {
      let bytes = 0;
      let byte: number;
      do {
        if (index >= encoded.length || ++bytes > 6) throw new OtpError("payload");
        byte = encoded.charCodeAt(index++) - 63;
        if (byte < 0 || byte > 63) throw new OtpError("payload");
      } while (byte >= 32);
    }
  }
  const coordinates = decodePolyline(encoded);
  if (
    coordinates.some(
      ([lng, lat]) =>
        !Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lng) || Math.abs(lng) > 180,
    )
  )
    throw new OtpError("payload");
  return { type: "LineString", coordinates };
}
function leg(value: Leg | null): TripLeg {
  if (!value?.mode || !knownModes.has(value.mode)) throw new OtpError("payload");
  const startTime = iso(value.start.estimated?.time ?? value.start.scheduledTime);
  const endTime = iso(value.end.estimated?.time ?? value.end.scheduledTime);
  if (Date.parse(endTime) < Date.parse(startTime)) throw new OtpError("payload");
  const state = value.tripOnServiceDate?.realTimeTripState;
  return {
    mode: otpTransportMode(value.mode) ?? "bus",
    startTime,
    endTime,
    scheduledStartTime: iso(value.start.scheduledTime),
    scheduledEndTime: iso(value.end.scheduledTime),
    // Tells whether a change of vehicles can be made. OTP keeps the wait apart from the walk.
    durationSeconds:
      value.mode === "WALK" ? (Date.parse(endTime) - Date.parse(startTime)) / 1000 : undefined,
    from: place(value.from),
    to: place(value.to),
    geometry: geometry(value.legGeometry?.points),
    route: value.route
      ? {
          shortName: value.route.shortName ?? "",
          longName: value.route.longName ?? "",
          color: otpRouteColor(value.route.color) ?? undefined,
        }
      : undefined,
    tripId: rideId(value),
    cancelled: state?.canceled,
    realtime:
      state?.updated === true ||
      state?.canceled === true ||
      value.start.estimated !== null ||
      value.end.estimated !== null,
    _intermediateStopCount:
      value.mode === "WALK" ? undefined : Math.max(0, value.stopCalls.length - 2),
  };
}
export function mapItinerary(value: Itinerary): TripItinerary {
  const startTime = iso(value.start);
  const endTime = iso(value.end);
  if (
    Date.parse(endTime) < Date.parse(startTime) ||
    !value.legs.length ||
    !Number.isInteger(value.numberOfTransfers)
  )
    throw new OtpError("payload");
  return {
    startTime,
    endTime,
    duration: nonnegative(value.duration),
    transfers: nonnegative(value.numberOfTransfers),
    walkDistance: Math.round(nonnegative(value.walkDistance)),
    legs: value.legs.map(leg),
  };
}

function journeyStop(call: StopCall, canceled: boolean): VehicleJourneyStop {
  const { schedule, stopLocation } = call;
  const planned = schedule?.time?.__typename === "ArrivalDepartureTime" ? schedule.time : null;
  // OTP reports a stop that is left out as punctual.
  const live = canceled ? null : call.realTime;
  const stop = stopLocation.__typename === "Stop" ? stopLocation : null;
  const time = (value: string | null | undefined) => (value ? iso(value) : undefined);
  const scheduledArrival = time(planned?.arrival);
  const scheduledDeparture = time(planned?.departure);
  const expectedArrival = time(live?.arrival?.time);
  const expectedDeparture = time(live?.departure?.time);
  return {
    stopId: `otp:${stopLocation.gtfsId}`,
    name: ("areaName" in stopLocation ? stopLocation.areaName : stopLocation.name) ?? "",
    // The area of a flexible service has no single position.
    ...latLngOrNull(stop?.lat, stop?.lon),
    platform: stop?.platformCode || undefined,
    scheduledArrival,
    scheduledDeparture,
    expectedArrival,
    expectedDeparture,
    delaySeconds:
      legDepartureDelaySeconds({
        startTime: expectedDeparture,
        scheduledStartTime: scheduledDeparture,
      }) ??
      legArrivalDelaySeconds({ endTime: expectedArrival, scheduledEndTime: scheduledArrival }),
    canceled,
    departed: Date.parse(expectedDeparture ?? scheduledDeparture ?? "") < Date.now(),
  };
}
/** The stops of a trip on its service day, or null when it does not run then. */
export function mapJourney(id: string, trip: Trip): VehicleJourney | null {
  const calls = trip.onServiceDate?.stopCalls;
  if (!calls?.length) return null;
  const states = trip.stoptimesForDate?.length === calls.length ? trip.stoptimesForDate : [];
  return {
    id,
    name: trip.route.shortName || trip.route.longName || "",
    provider: "otp",
    stops: calls.map((call, i) => journeyStop(call, states[i]?.realtimeState === "CANCELED")),
  };
}
