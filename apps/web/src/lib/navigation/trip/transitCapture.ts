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

import { itemAt, useNavigationStore } from "@openmapx/core";
import { transitStopAreaSchema, transitStopsNeedingAreas } from "@openmapx/core/navigation";
import type { JourneyStopLike } from "@openmapx/core/navigation/api";
import {
  type ApiClient,
  type BuildTransitPackageResult,
  buildTransitNavigationPackage,
  fetchTransitStopArea,
  fetchVehicleJourney,
  journeyStopsWithContributors,
  type TransitStopAreaRequest,
} from "@openmapx/core/navigation/api";
import type { TransitStopArea, TripItinerary } from "@openmapx/mobility-core/transit";

/** How many journeys are fetched at once. */
export const CAPTURE_CONCURRENCY = 4;
/** One slow provider must not hold up the whole start. */
export const CAPTURE_TIMEOUT_MS = 8_000;

export interface CaptureOutcome {
  tripId: string;
  status: "captured" | "missing";
}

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

export type PrepareTransitStartResult =
  | {
      ok: true;
      startPackage: Extract<BuildTransitPackageResult, { ok: true }>["startPackage"];
      outcomes: CaptureOutcome[];
    }
  | { ok: false; code: "aborted" | "no-destination" | "invalid-package" };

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
 * Fetches one journey, or reports that it could not be had.
 *
 * Never throws: a leg with no journey is a *result*, not an error, and the
 * caller's job is to represent that honestly rather than to abandon the trip.
 * An abort is the one exception the caller must distinguish, so it is returned
 * as a flag rather than swallowed.
 */
async function fetchJourneyStops(
  tripId: string,
  client: ApiClient,
  signal: AbortSignal | undefined,
): Promise<{ stops: readonly JourneyStopLike[] | undefined; aborted: boolean }> {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort);
  const timer = setTimeout(() => controller.abort(), CAPTURE_TIMEOUT_MS);
  try {
    const envelope = await fetchVehicleJourney({ tripId }, client, { signal: controller.signal });
    const stops = journeyStopsWithContributors(envelope.data);
    return { stops, aborted: false };
  } catch {
    // The caller aborting is different from the fetch failing: one means the
    // user moved on, the other means this leg degrades to schedule times.
    return {
      stops: undefined,
      aborted: signal?.aborted === true,
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Fetches one stop's shape, or nothing. A stop without one is followed as a
 * circle around its point, so a failure here only costs precision.
 */
async function fetchStopArea(
  stop: TransitStopAreaRequest,
  client: ApiClient,
  signal: AbortSignal | undefined,
): Promise<TransitStopArea | null> {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort);
  const timer = setTimeout(() => controller.abort(), CAPTURE_TIMEOUT_MS);
  try {
    return await fetchTransitStopArea(stop, client, { signal: controller.signal });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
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
  if (input.signal?.aborted) return { ok: false, code: "aborted" };
  const tripIds = riddenTripIds(input.itinerary);

  // The stops' shapes travel too: underground there is no fetching them later.
  const needs = transitStopsNeedingAreas(input.itinerary);
  const captures = await Promise.all([
    pMap(tripIds, (tripId) => fetchJourneyStops(tripId, input.client, input.signal), {
      concurrency: CAPTURE_CONCURRENCY,
      signal: input.signal,
    }),
    pMap(needs, (stop) => fetchStopArea(stop, input.client, input.signal), {
      concurrency: CAPTURE_CONCURRENCY,
      signal: input.signal,
    }),
  ]).catch((error: unknown) => {
    if (input.signal?.aborted) return null;
    throw error;
  });
  if (!captures) return { ok: false, code: "aborted" };
  const [fetched, areas] = captures;
  if (input.signal?.aborted || fetched.some((result) => result.aborted)) {
    return { ok: false, code: "aborted" };
  }

  const journeys: Record<string, readonly JourneyStopLike[] | undefined> = {};
  const outcomes: CaptureOutcome[] = [];
  for (const [index, tripId] of tripIds.entries()) {
    // pMap returns one result per trip, in order.
    const stops = itemAt(fetched, index, "journey result").stops;
    journeys[tripId] = stops;
    outcomes.push({ tripId, status: stops && stops.length > 0 ? "captured" : "missing" });
  }

  const stopAreas: Record<string, TransitStopArea> = {};
  needs.forEach((need, index) => {
    const area = areas[index];
    // A malformed area must cost only its own stop, never the whole start.
    if (area && transitStopAreaSchema.safeParse(area).success) stopAreas[need.key] = area;
  });

  // As they are now: capturing the stops takes a while.
  const { voiceEnabled, keepScreenOn } = useNavigationStore.getState();
  const built = buildTransitNavigationPackage({
    journey: input.journey,
    itinerary: input.itinerary,
    journeys,
    stopAreas,
    replanOptions: input.replanOptions,
    locale: input.locale,
    units: input.units,
    settings: { voiceEnabled, keepScreenOn, alightAlertsEnabled: true },
    capturedAtMs: input.capturedAtMs,
  });
  if (!built.ok) return { ok: false, code: built.code };
  return { ok: true, startPackage: built.startPackage, outcomes };
}

/**
 * Which legs the rider should be told are running on schedule data alone.
 *
 * Returned as leg indices rather than a boolean so the UI can mark the specific
 * leg, which is the difference between a useful warning and a vague one.
 */
export function degradedLegIndices(
  itinerary: TripItinerary,
  outcomes: readonly CaptureOutcome[],
): number[] {
  const missing = new Set(
    outcomes.filter((outcome) => outcome.status === "missing").map((outcome) => outcome.tripId),
  );
  const indices: number[] = [];
  for (const [index, leg] of (itinerary.legs ?? []).entries()) {
    if (leg.tripId && missing.has(leg.tripId)) indices.push(index);
  }
  return indices;
}
