import type { Attribution } from "@openmapx/mobility-core/attribution";
import {
  captureResultContributors,
  contributorsForField,
  type FieldContributors,
  readCapturedContributors,
  readCapturedFieldContributors,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import { selectStopPlatform } from "@openmapx/mobility-core/platform";
import type { MobilityEnvelope } from "@openmapx/mobility-core/result";
import type { TransitPlatformEvidence, VehicleJourney } from "@openmapx/mobility-core/transit";
import type { TransitLegCapture } from "./mobileProtocol";
import { type ItineraryDates, stopsAreCurrent } from "./transitArrival";

/**
 * Capturing the stop sequence a transit leg actually rides, so guidance can
 * continue without a network connection.
 *
 * A live vehicle journey lists every stop on the line; a leg rides a slice of
 * it. Storing the whole journey would waste space and, worse, let the engine
 * reason about stops the traveller never passes.
 */

/** Minimal stop shape these helpers need, satisfied by the transit wire types. */
export interface JourneyStopLike {
  contributors?: readonly Attribution[];
  fieldContributors?: FieldContributors;
  stopId: string;
  name?: string;
  lat?: number;
  lng?: number;
  arrivalPlatform?: TransitPlatformEvidence;
  departurePlatform?: TransitPlatformEvidence;
  platform?: string;
  scheduledPlatform?: string;
  scheduledArrival?: string;
  scheduledDeparture?: string;
  expectedArrival?: string;
  expectedDeparture?: string;
  /** How late the vehicle is, from providers that do not give expected times. */
  delaySeconds?: number;
  canceled?: boolean;
  departed?: boolean;
}

export type JourneyOccupancy = NonNullable<TransitLegCapture["occupancy"]>;

/** Same age bound as other live transit observations. */
export const JOURNEY_OCCUPANCY_MAX_AGE_MS = 90_000;

/** Keep only reported crowding from this trip. A forecast may be useful in the plan
 * but fetching it again does not turn it into a measurement. */
export function journeyOccupancy(
  tripId: string,
  { data, freshness, attributions }: MobilityEnvelope<VehicleJourney>,
): JourneyOccupancy | undefined {
  if (
    data?.id !== tripId ||
    !freshness?.hasRealtimeData ||
    freshness.isStale ||
    freshness.isPartial ||
    /forecast/i.test(data.serviceInfo?.occupancySource ?? "")
  )
    return undefined;

  const service = data.serviceInfo;
  const level = data.occupancy ?? service?.occupancy;
  if (!level || !["low", "medium", "high", "overcrowded"].includes(level)) return undefined;

  const fetchedAtMs = Date.parse(freshness.fetchedAt);
  const observedAtMs = Date.parse(
    service?.occupancyUpdatedAt ?? freshness.dataAsOf ?? freshness.fetchedAt,
  );
  const lag = fetchedAtMs - observedAtMs;
  if (!Number.isFinite(lag) || observedAtMs < 0 || lag < 0 || lag > JOURNEY_OCCUPANCY_MAX_AGE_MS)
    return undefined;

  const source =
    service?.occupancy === level &&
    (service.contributors !== undefined || service.fieldContributors !== undefined)
      ? service
      : data;
  return {
    level,
    observedAtMs,
    contributors: contributorsForField(
      {
        contributors: captureResultContributors(source, attributions ?? []),
        fieldContributors: readCapturedFieldContributors(
          "fieldContributors" in source ? source.fieldContributors : undefined,
        ),
      },
      "occupancy",
    ),
  };
}

/** Bind indexed overrides before the ridden slice loses the original stop indices. */
export function journeyStopsWithContributors<T extends JourneyStopLike>(
  journey:
    | { stops?: readonly T[]; contributors?: unknown; fieldContributors?: unknown }
    | null
    | undefined,
): (T & JourneyStopLike)[] | undefined {
  if (!Array.isArray(journey?.stops)) return undefined;
  const contributors = readCapturedContributors(journey.contributors);
  const fields = readCapturedFieldContributors(journey.fieldContributors);
  return journey.stops.map((stop: T, i: number) => {
    if (!stop || stop.contributors !== undefined || stop.fieldContributors !== undefined)
      return stop;
    if (!fields) return contributors === undefined ? stop : { ...stop, contributors };
    const prefix = `stops.${i}`;
    const fieldContributors = Object.fromEntries(
      Object.keys(stop).map((key) => [
        key,
        contributorsForField({ fieldContributors: fields }, `${prefix}.${key}`),
      ]),
    );
    return { ...stop, fieldContributors };
  });
}

/**
 * Slices a full vehicle journey's stop list down to the segment a single leg
 * rides — board stop through alight stop, inclusive.
 *
 * On a circular route (Ringlinie) a stop id can appear more than once, so the
 * alight stop is always matched *after* the board stop. Falls back to the whole
 * list when the endpoints cannot be located, because a shorter-but-wrong slice
 * would be worse than a longer correct one.
 */
export function sliceJourneyToLeg<T extends { stopId: string }>(
  stops: T[],
  fromStopId?: string,
  toStopId?: string,
): T[] {
  const fromIdx = fromStopId ? stops.findIndex((s) => s.stopId === fromStopId) : -1;
  const toIdx =
    fromIdx !== -1 && toStopId
      ? stops.findIndex((s, i) => i > fromIdx && s.stopId === toStopId)
      : toStopId
        ? stops.findIndex((s) => s.stopId === toStopId)
        : -1;
  return fromIdx !== -1 && toIdx !== -1 && toIdx > fromIdx
    ? stops.slice(fromIdx, toIdx + 1)
    : stops;
}

/** A leg as `captureTransitLegStops` needs to see it. */
export interface CapturableLeg {
  /** Present only on transit legs; walking legs have none and are skipped. */
  tripId?: string;
  scheduledStartTime?: string;
  scheduledEndTime?: string;
  from?: { stopId?: string; platformCode?: string; scheduledPlatformCode?: string };
  to?: { stopId?: string; platformCode?: string; scheduledPlatformCode?: string };
}

const MAX_CAPTURED_STOPS = 2_000;

function bounded(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.length <= max ? value : undefined;
}

function copyPlatform(
  evidence: TransitPlatformEvidence | undefined,
): TransitPlatformEvidence | undefined {
  if (
    !evidence ||
    !bounded(evidence.code, 64) ||
    !bounded(evidence.sourceId, 128) ||
    !["schedule", "correction", "realtime"].includes(evidence.kind)
  )
    return undefined;
  const result: TransitPlatformEvidence = {
    code: evidence.code,
    kind: evidence.kind,
    sourceId: evidence.sourceId,
  };
  for (const field of ["scheduledCode", "recordedAt", "fetchedAt"] as const) {
    const value = bounded(evidence[field], 64);
    if (value !== undefined) result[field] = value;
  }
  return result;
}

/** A vehicle is never a day late, so a greater delay is a mistake of the source. */
const MAX_DELAY_SECONDS = 86_400;

function copyStop(stop: JourneyStopLike): TransitLegCapture["stops"][number] {
  // Capture a bounded projection so newer provider fields cannot break an installed shell.
  return {
    contributors: readCapturedContributors(stop.contributors),
    fieldContributors: readCapturedFieldContributors(
      stop.fieldContributors,
    ) as TransitLegCapture["stops"][number]["fieldContributors"],
    stopId: stop.stopId,
    name: typeof stop.name === "string" ? stop.name.slice(0, 512) : "",
    lat: stop.lat ?? 0,
    lng: stop.lng ?? 0,
    arrivalPlatform: copyPlatform(stop.arrivalPlatform),
    departurePlatform: copyPlatform(stop.departurePlatform),
    platform: bounded(stop.platform, 64),
    scheduledPlatform: bounded(stop.scheduledPlatform, 64),
    scheduledArrival: bounded(stop.scheduledArrival, 64),
    scheduledDeparture: bounded(stop.scheduledDeparture, 64),
    expectedArrival: bounded(stop.expectedArrival, 64),
    expectedDeparture: bounded(stop.expectedDeparture, 64),
    delaySeconds:
      typeof stop.delaySeconds === "number" && Math.abs(stop.delaySeconds) <= MAX_DELAY_SECONDS
        ? stop.delaySeconds
        : undefined,
    canceled: typeof stop.canceled === "boolean" ? stop.canceled : undefined,
    departed: typeof stop.departed === "boolean" ? stop.departed : undefined,
  };
}

function hasUsableCoordinates(stop: JourneyStopLike): boolean {
  return (
    !!stop &&
    typeof stop.stopId === "string" &&
    stop.stopId.length <= 128 &&
    typeof stop.lat === "number" &&
    Number.isFinite(stop.lat) &&
    Math.abs(stop.lat) <= 90 &&
    typeof stop.lng === "number" &&
    Number.isFinite(stop.lng) &&
    Math.abs(stop.lng) <= 180
  );
}

/**
 * Builds one capture per ridden transit leg.
 *
 * A leg whose journey could not be fetched produces an explicit `missing`
 * capture rather than fabricated stops — the engine then falls back to the
 * itinerary's own endpoints and times, and says so.
 */
export function captureTransitLegStops(
  legs: readonly CapturableLeg[],
  journeysByTripId: Readonly<Record<string, readonly JourneyStopLike[] | undefined>>,
  capturedAtMs: number,
  occupancyByTrip?: ReadonlyMap<string, JourneyOccupancy>,
): TransitLegCapture[] {
  const captures: TransitLegCapture[] = [];
  legs.forEach((leg, legIndex) => {
    // Walking legs have no trip to capture.
    if (!leg.tripId) return;

    const journey = journeysByTripId[leg.tripId];
    if (!journey || journey.length === 0) {
      captures.push({
        legIndex,
        tripId: leg.tripId,
        capturedAtMs,
        status: "missing",
        stops: [],
      });
      return;
    }

    const valid = journey.filter(hasUsableCoordinates);
    const from = matchingOccurrence(
      valid,
      leg.from?.stopId,
      0,
      leg.scheduledStartTime,
      "scheduledDeparture",
    );
    const to = matchingOccurrence(
      valid,
      leg.to?.stopId,
      from + 1,
      leg.scheduledEndTime,
      "scheduledArrival",
    );
    const sliced =
      from >= 0 && to > from && to - from < MAX_CAPTURED_STOPS ? valid.slice(from, to + 1) : [];

    captures.push({
      legIndex,
      tripId: leg.tripId,
      capturedAtMs,
      status: sliced.length > 0 ? "captured" : "missing",
      occupancy: sliced.length ? occupancyByTrip?.get(leg.tripId) : undefined,
      stops: sliced.map(copyStop),
    });
  });
  return captures;
}

/**
 * Refresh predictions without changing which stop occurrences the rider is following.
 * A ride without a matching update keeps its original object, so the session
 * can tell which rides were renewed even when itinerary timestamps stay fixed.
 */
export function refreshTransitCaptures(
  captures: readonly TransitLegCapture[],
  legs: readonly CapturableLeg[],
  journeys: Readonly<Record<string, readonly JourneyStopLike[] | undefined>>,
  nowMs: number,
  occupancyByTrip?: ReadonlyMap<string, JourneyOccupancy>,
): TransitLegCapture[] {
  const updates = captureTransitLegStops(legs, journeys, nowMs, occupancyByTrip);
  return captures.map((capture) => {
    const next = updates.find(
      (c) =>
        c.legIndex === capture.legIndex && c.tripId === capture.tripId && c.status === "captured",
    );
    if (capture.status === "missing" && next) return next;
    if (
      capture.status !== "captured" ||
      !next ||
      next.stops.length !== capture.stops.length ||
      next.stops.some((stop, i) => stop.stopId !== capture.stops[i]?.stopId)
    )
      return capture;
    return {
      ...capture,
      capturedAtMs: nowMs,
      occupancy:
        next.occupancy &&
        capture.occupancy &&
        next.occupancy.observedAtMs < capture.occupancy.observedAtMs
          ? capture.occupancy
          : next.occupancy,
      stops: capture.stops.map((stop, i) => {
        const {
          expectedArrival: _arrival,
          expectedDeparture: _departure,
          delaySeconds: _delay,
          platform: _platform,
          canceled: _cancelled,
          departed: _departed,
          ...stable
        } = stop;
        const fresh = next.stops[i];
        if (!fresh) return stop;
        // Stable labels and scheduled times keep the original snapshot. Only the
        // live fields come from this update, including explicit empty evidence.
        const liveFields = new Set([
          "expectedArrival",
          "expectedDeparture",
          "delaySeconds",
          "platform",
          "scheduledPlatform",
          "arrivalPlatform",
          "departurePlatform",
          "canceled",
          "departed",
        ]);
        // An omitted status cannot reinstate a skipped endpoint. Keep its original credit too.
        const keepSkip =
          stop.canceled &&
          fresh.canceled === undefined &&
          (i === 0 || i === capture.stops.length - 1);
        if (keepSkip) liveFields.delete("canceled");
        const merged = {
          ...stable,
          expectedArrival: fresh.expectedArrival,
          expectedDeparture: fresh.expectedDeparture,
          delaySeconds: fresh.delaySeconds,
          platform: fresh.platform,
          scheduledPlatform: fresh.scheduledPlatform,
          arrivalPlatform: fresh.arrivalPlatform,
          departurePlatform: fresh.departurePlatform,
          canceled: keepSkip ? true : fresh.canceled,
          departed: fresh.departed,
        };
        // Most captures have one receipt for every populated field. Keep that
        // representation across refreshes instead of multiplying the payload.
        const fields = Object.keys(merged).filter(
          (key) =>
            key !== "contributors" &&
            key !== "fieldContributors" &&
            merged[key as keyof typeof merged] !== undefined,
        );
        if (
          !stop.fieldContributors &&
          !fresh.fieldContributors &&
          (!fields.some((key) => liveFields.has(key)) ||
            JSON.stringify(stop.contributors) === JSON.stringify(fresh.contributors))
        )
          return merged;
        const fieldContributors = Object.fromEntries(
          fields.map((key) => [key, contributorsForField(liveFields.has(key) ? fresh : stop, key)]),
        );
        return {
          ...merged,
          fieldContributors,
          contributors: snapshotContributors(...Object.values(fieldContributors)),
        };
      }),
    };
  });
}

/** Scheduled timestamps identify a particular visit on loop services; predictions never choose it. */
function matchingOccurrence(
  stops: readonly JourneyStopLike[],
  id: string | undefined,
  start: number,
  time: string | undefined,
  field: "scheduledDeparture" | "scheduledArrival",
): number {
  const candidates = stops.flatMap((stop, i) => (i >= start && stop.stopId === id ? [i] : []));
  if (candidates.length < 2 || !time || !Number.isFinite(Date.parse(time)))
    return candidates[0] ?? -1;
  const timestamp = Date.parse(time);
  const exact = candidates.find((i) => Date.parse(stops[i]?.[field] ?? "") === timestamp);
  // Ambiguous occurrence identity is unavailable, rather than a different lap.
  return exact ?? -1;
}

/**
 * The platform of a ride's departure or arrival. The captured stops know more
 * about it, but the itinerary counts where it is newer or alone names one.
 * Capture endpoints already identify the ridden occurrence, including loops.
 * A service skipping a stop has no platform there.
 */
export function selectLegPlatform(
  itinerary: ItineraryDates,
  leg: CapturableLeg,
  legIndex: number,
  captures: readonly TransitLegCapture[],
  event: "arrival" | "departure",
): ReturnType<typeof selectStopPlatform> & { skipped?: true; skipContributors?: Attribution[] } {
  const endpoint = event === "departure" ? leg.from : leg.to;
  const planned = selectStopPlatform(
    { platform: endpoint?.platformCode, scheduledPlatform: endpoint?.scheduledPlatformCode },
    event,
  );
  const capture = captures.find(
    (c) => c.legIndex === legIndex && c.tripId === leg.tripId && c.status === "captured",
  );
  const stop = event === "departure" ? capture?.stops[0] : capture?.stops.at(-1);
  if (!capture || !stop) return planned;
  // A newer itinerary can move a platform without confirming that the train calls here again.
  if (stop.canceled && stop.stopId === endpoint?.stopId) {
    return {
      ...selectStopPlatform({}, event),
      skipped: true,
      skipContributors: contributorsForField(stop, "canceled"),
    };
  }
  if (planned.code && !stopsAreCurrent(capture, itinerary)) return planned;
  const captured = selectStopPlatform(stop, event);
  return captured.code ? captured : planned;
}
