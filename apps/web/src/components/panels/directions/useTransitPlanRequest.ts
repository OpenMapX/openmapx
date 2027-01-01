"use client";

import type { TransitReplanOptions } from "@openmapx/core";
import {
  preferredModesToMotis,
  TRANSIT_ACCESS_MOTIS_MODES,
  TRANSIT_ACCESS_RENTAL_FORM_FACTORS,
  useRouteInGermany,
  useTransitPlanningCapabilities,
} from "@openmapx/core";
import { useMemo } from "react";
import { routeTarget } from "@/lib/directions/routeTarget";
import { placedCoordinates } from "./directionsRequests";
import { useSettledTripTime, useTripClockZones } from "./tripClock";
import type { TransitDirectionsSnapshot } from "./useTransitDirectionsPlan";

/** Bind rentals to the first advertised inventory that offers the requested vehicle. */
export function transitPlanningMetadata<M extends { rentalFormFactors?: readonly string[] }>(
  capabilities: { providers: readonly { id: string; metadata?: M }[] } | undefined,
  factors?: readonly string[],
): M | undefined {
  return capabilities?.providers.find(
    ({ metadata }) =>
      metadata &&
      (!factors ||
        !metadata.rentalFormFactors ||
        metadata.rentalFormFactors.some((factor) => factors.includes(factor.toUpperCase()))),
  )?.metadata;
}

/**
 * Resolves the directions panel's transit settings into what the planners are
 * asked: the settled times, the MOTIS modes and access legs, the
 * Deutschlandticket gate, and whether the trip is a chain of connections.
 */
export function useTransitPlanRequest({
  enabled,
  timeMode,
  waypoints,
  transitDepartureTime,
  transitArrivalTime,
  transitPreferredModes,
  transitRoutePreference,
  transitAccessMode,
  wheelchairRequired,
  maxTransfers,
  transferBuffer,
  requireBikeTransport,
  bikeHillPreference: savedHillPreference,
  deutschlandticketOnly,
}: TransitDirectionsSnapshot) {
  const origin = routeTarget(waypoints[0]);
  const destination = routeTarget(waypoints.at(-1));
  const routeWaypoints = useMemo(() => placedCoordinates(waypoints), [waypoints]);
  const allWaypointsFilled = routeWaypoints.length === waypoints.length && waypoints.length >= 2;
  const { data: transitPlanningCapabilities } = useTransitPlanningCapabilities(enabled);
  const zones = useTripClockZones(waypoints);
  const settledDepartureTime = useSettledTripTime(transitDepartureTime, zones.depart, 500);
  const settledArrivalTime = useSettledTripTime(transitArrivalTime, zones.arrive, 500);
  const departAt =
    enabled && timeMode === "depart" && settledDepartureTime instanceof Date
      ? settledDepartureTime.toISOString()
      : undefined;
  const arriveBy =
    enabled && timeMode === "arrive" && settledArrivalTime instanceof Date
      ? settledArrivalTime.toISOString()
      : undefined;

  // "Fewer transfers" / "Less walking" re-rank the returned Pareto front, so
  // fetch a few extra alternatives to give the sort something to choose from.
  const ranksClientSide =
    transitRoutePreference === "fewerTransfers" || transitRoutePreference === "lessWalking";
  const effectiveNumItineraries = ranksClientSide ? 5 : 3;

  // The Deutschlandticket filter is Germany-only; gate it on both endpoints
  // resolving to DE so we never silently constrain a route that leaves Germany.
  // Only resolve the endpoints' country when the toggle is actually on:
  // bothInGermany is consumed solely by deutschlandticketActive below, so an
  // off toggle must not fire two reverse-geocodes per transit route. (The
  // options panel resolves it separately to decide whether to show the toggle.)
  const { bothInGermany } = useRouteInGermany(
    enabled && deutschlandticketOnly ? origin : null,
    enabled && deutschlandticketOnly ? destination : null,
  );
  const deutschlandticketActive = enabled && bothInGermany && deutschlandticketOnly;

  // Send the user's raw Prefer selection plus a Deutschlandticket flag; each
  // transit provider applies the D-Ticket restriction its own (most accurate)
  // way server-side (MOTIS intersects modes; providers that can't step aside).
  const effectiveMotisModes = useMemo(
    () => preferredModesToMotis(transitPreferredModes),
    [transitPreferredModes],
  );

  const accessModes = TRANSIT_ACCESS_MOTIS_MODES[transitAccessMode];
  const rentalFormFactors = TRANSIT_ACCESS_RENTAL_FORM_FACTORS[transitAccessMode];
  const bikeHillPreference =
    transitAccessMode === "bike" || transitAccessMode === "bike_share"
      ? savedHillPreference
      : "default";
  const metadata = transitPlanningMetadata(transitPlanningCapabilities, rentalFormFactors);
  const rentalSource = rentalFormFactors ? metadata?.source : undefined;
  const rentalInstance = rentalFormFactors ? metadata?.instance : undefined;
  const capabilityEpoch = metadata?.datasetEpoch;

  // Snapshot of the resolved MOTIS options to hand to navigation, so an on-trip
  // replan reuses the same modes/access/wheelchair/D-Ticket gate the plan used.
  const replanOptions = useMemo<TransitReplanOptions>(
    () => ({
      modes: effectiveMotisModes,
      wheelchairRequired,
      maxTransfers: maxTransfers ?? undefined,
      transferBuffer,
      requireBikeTransport,
      bikeHillPreference,
      rentalFormFactors,
      rentalSource,
      rentalInstance,
      capabilityEpoch,
      preTransitModes: accessModes.preTransitModes,
      // A bike taken aboard is there after the ride too.
      postTransitModes: requireBikeTransport
        ? accessModes.preTransitModes
        : accessModes.postTransitModes,
      directModes: accessModes.directModes,
      deutschlandticketOnly: deutschlandticketActive,
    }),
    [
      effectiveMotisModes,
      wheelchairRequired,
      maxTransfers,
      transferBuffer,
      requireBikeTransport,
      bikeHillPreference,
      rentalFormFactors,
      rentalSource,
      rentalInstance,
      capabilityEpoch,
      accessModes,
      deutschlandticketActive,
    ],
  );

  // A transit journey with intermediate stops (or with any stop time) is a
  // chain of connections, one per segment; the point-to-point planner cannot
  // express it, so exactly one of the two queries runs.
  const isChained =
    enabled &&
    allWaypointsFilled &&
    (waypoints.length > 2 || waypoints.some((wp) => wp.schedule !== undefined));

  const chainRequest = useMemo(
    () =>
      isChained
        ? {
            waypoints: routeWaypoints.map(([lng, lat]) => ({ lat, lng })),
            schedules: waypoints.map((wp) => wp.schedule ?? null),
            ...(departAt ? { departureTime: departAt } : {}),
            ...(arriveBy ? { arrivalTime: arriveBy } : {}),
            ...replanOptions,
          }
        : null,
    [isChained, routeWaypoints, waypoints, departAt, arriveBy, replanOptions],
  );

  const planArgs = { numItineraries: effectiveNumItineraries, ...replanOptions };

  return {
    allWaypointsFilled,
    origin,
    destination,
    /** The settled departure time, set only while transit plans a depart-at trip. */
    departAt,
    /** The settled arrival time, set only while transit plans an arrive-by trip. */
    arriveBy,
    isChained,
    chainRequest,
    /** The point-to-point planner's options, without endpoints, time or page. */
    planArgs,
    replanOptions,
  };
}
