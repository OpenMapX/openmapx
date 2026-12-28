import type { JourneyIntent } from "@openmapx/core";
import pMap from "p-map";
/**
 * Capturing a transit trip before it starts.
 *
 * A planned itinerary says which train, not which stops that train makes — and
 * counting stops is how a rider knows when to get off. Underground, that count
 * is the only thing they have. So before the session starts, while the
 * connection still works, each ridden leg's journey is fetched once and sliced
 * from boarding to alighting.
 *
 * A leg whose journey cannot be fetched becomes an explicit `missing` capture.
 * That is the whole point: the shell can then say "we do not know the
 * intermediate stops for this leg" and fall back to the schedule, rather than
 * invent stops that would put someone off a train in the wrong place.
 */

import { useNavigationStore } from "@openmapx/core";
import { transitStopAreaSchema, transitStopsNeedingAreas } from "@openmapx/core/navigation";
import {
  type ApiClient,
  type BuildTransitPackageResult,
  buildTransitNavigationPackage,
  fetchTransitStopArea,
  fetchVehicleJourney,
  type JourneyOccupancy,
  journeyOccupancy,
  journeyStopsWithContributors,
} from "@openmapx/core/navigation/api";
import type { TransitStopArea, TripItinerary } from "@openmapx/mobility-core/transit";

/** How many journeys are fetched at once. */
export const CAPTURE_CONCURRENCY = 4;
/** One slow provider must not hold up the whole start. */
export const CAPTURE_TIMEOUT_MS = 8_000;

export interface PrepareTransitStartInput {
  itinerary: TripItinerary;
  client: ApiClient;
  locale: "en" | "de";
  units: "metric" | "imperial";
  journey?: JourneyIntent;
  replanOptions?: Record<string, unknown>;
  capturedAtMs: number;
  signal?: AbortSignal;
}

export type PrepareTransitStartResult = BuildTransitPackageResult | { ok: false; code: "aborted" };

/** Whether there is anything to ride. The session refuses a trip without it. */
export function hasRide(itinerary: TripItinerary): boolean {
  return itinerary.legs.some((leg) => leg.mode !== "walking" && !!leg.route);
}

/** Legs the rider walks, cycles or drives; none has a stop list to count. */
const STREET_MODES = new Set(["walking", "cycling", "driving"]);

/**
 * The distinct trips actually ridden.
 *
 * Deduplicated because a trip can legitimately appear twice — a circular route
 * boarded and re-boarded, or a leg split across a stop — and fetching the same
 * journey twice buys nothing but latency at the worst moment.
 */
function riddenTripIds(itinerary: TripItinerary): string[] {
  const seen = new Set<string>();
  for (const leg of itinerary.legs ?? []) {
    const tripId = leg.tripId;
    // A street leg has no trip to capture; its geometry is already in the
    // itinerary, and it carries no stop list to count down.
    if (!tripId || STREET_MODES.has(leg.mode)) continue;
    seen.add(tripId);
  }
  return [...seen];
}

/**
 * Builds a startable transit package from a planned itinerary.
 *
 * The rotating refresh token stays where it already is — inside the itinerary
 * this package carries — and is never lifted out into a field of its own, so
 * there is exactly one place it can leak from and the snapshot stripping that
 * runs on every outbound projection already covers it.
 */
export async function prepareTransitStart(
  input: PrepareTransitStartInput,
): Promise<PrepareTransitStartResult> {
  const { client, signal } = input;
  if (signal?.aborted) return { ok: false, code: "aborted" };
  const tripIds = riddenTripIds(input.itinerary);
  // The stops' shapes travel too: underground there is no fetching them later.
  const needs = transitStopsNeedingAreas(input.itinerary);

  const request = { signal, timeoutMs: CAPTURE_TIMEOUT_MS };
  const pool = { signal, concurrency: CAPTURE_CONCURRENCY };
  // What cannot be had is a result, not an error: a leg without its journey runs on
  // the schedule, and a stop without a shape is a circle around its point.
  const occupancyByTrip = new Map<string, JourneyOccupancy>();
  const captures = await Promise.all([
    pMap(
      tripIds,
      (tripId) =>
        fetchVehicleJourney({ tripId }, client, request)
          .then((envelope) => {
            const occupancy = journeyOccupancy(tripId, envelope);
            if (occupancy) occupancyByTrip.set(tripId, occupancy);
            return journeyStopsWithContributors(envelope.data);
          })
          .catch(() => undefined),
      pool,
    ),
    pMap(needs, (stop) => fetchTransitStopArea(stop, client, request).catch(() => null), pool),
  ]).catch((error: unknown) => {
    if (signal?.aborted) return null;
    throw error;
  });
  if (!captures || signal?.aborted) return { ok: false, code: "aborted" };
  const [journeyStops, areas] = captures;
  // One result per trip, in order.
  const journeys = Object.fromEntries(tripIds.map((tripId, i) => [tripId, journeyStops[i]]));

  const stopAreas: Record<string, TransitStopArea> = {};
  needs.forEach((need, index) => {
    const area = areas[index];
    // A malformed area must cost only its own stop, never the whole start.
    if (area && transitStopAreaSchema.safeParse(area).success) stopAreas[need.key] = area;
  });

  // As they are now: capturing the stops takes a while.
  const { voiceEnabled, keepScreenOn } = useNavigationStore.getState();
  return buildTransitNavigationPackage({
    journey: input.journey,
    itinerary: input.itinerary,
    journeys,
    occupancyByTrip,
    stopAreas,
    replanOptions: input.replanOptions,
    locale: input.locale,
    units: input.units,
    settings: { voiceEnabled, keepScreenOn },
    capturedAtMs: input.capturedAtMs,
  });
}
