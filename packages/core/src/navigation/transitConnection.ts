import { platformChanged } from "@openmapx/mobility-core/platform";
import type {
  AlertSeverity,
  ServiceAlert,
  TransitPlace,
  TripItinerary,
  TripLeg,
} from "@openmapx/mobility-core/transit";
import type { TransitLegCapture } from "./mobileProtocol";
import { expectedArrivalMs, expectedDepartureMs, type ItineraryDates } from "./transitArrival";
import { isTransitRide } from "./transitStopAreas";
import { selectLegPlatform } from "./transitStops";

/**
 * Transfer, connection-risk, platform and service-alert logic, shared by the
 * navigation session and the screens: two implementations of "is this
 * connection missed?" would tell one rider two different things about the same
 * train.
 *
 * Everything here is pure and free of React, so it also runs in a background
 * callback.
 */

/** Most severe first. Shared so a banner and a spoken cue rank alerts alike. */
export const SEVERITY_PRIORITY: Record<AlertSeverity, number> = {
  critical: 4,
  severe: 3,
  warning: 2,
  info: 1,
};

export interface TransitTransfer {
  /** The next transit leg the rider changes onto. */
  nextLeg: TripLeg;
  /** Total walking time between the current leg and `nextLeg`, in seconds. */
  walkSeconds: number;
}

/**
 * The ride the same vehicle goes on to after `currentIndex`: its line or trip
 * number changes and the rider stays seated. Null when the rider leaves the
 * vehicle there, which includes an onward ride that is cancelled.
 */
export function continuingRideFor<T extends Pick<TripLeg, "interlineWithPrevious" | "cancelled">>(
  legs: readonly T[],
  currentIndex: number,
): T | null {
  const next = legs[currentIndex + 1];
  return next?.interlineWithPrevious && !next.cancelled ? next : null;
}

/**
 * Find the transit leg the rider changes onto after `currentIndex`, plus the
 * walking time to reach it (summed across any intervening walk legs). Returns
 * null when the rider changes nowhere: the current leg is the last ride, or its
 * vehicle continues as the next one (see {@link continuingRideFor}).
 */
export function nextTransferFor(legs: TripLeg[], currentIndex: number): TransitTransfer | null {
  if (continuingRideFor(legs, currentIndex)) return null;
  let walkSeconds = 0;
  for (const leg of legs.slice(currentIndex + 1)) {
    if (leg.mode !== "walking" && leg.route) {
      return { nextLeg: leg, walkSeconds };
    }
    walkSeconds += leg.durationSeconds ?? 0;
  }
  return null;
}

type LiveItinerary = Pick<TripItinerary, "legs"> & ItineraryDates;

/** The leg where the rider leaves the vehicle, including any changes of line on board. */
export function alightLegIndex(legs: readonly TripLeg[], index: number): number {
  let end = index;
  while (continuingRideFor(legs, end)) end++;
  return end;
}

/** Only the stops where the rider boards and leaves matter, even on a through train. */
export function skippedRideStop(
  itinerary: LiveItinerary,
  legIndex: number,
  captures: readonly TransitLegCapture[],
  phase: "waiting-to-board" | "riding" = "waiting-to-board",
) {
  const { legs } = itinerary;
  const first = legs[legIndex];
  if (!first || first.mode === "walking" || first.cancelled) return null;
  const departure =
    phase === "waiting-to-board"
      ? selectLegPlatform(itinerary, first, legIndex, captures, "departure")
      : null;
  if (departure?.skipped) {
    return {
      event: "departure" as const,
      contributors: departure.skipContributors,
      stop: first.from.name,
      line: first.route?.shortName || first.route?.longName || "",
    };
  }
  const end = alightLegIndex(legs, legIndex);
  const last = legs[end];
  if (!last) return null;
  const arrival = selectLegPlatform(itinerary, last, end, captures, "arrival");
  if (!arrival.skipped) return null;
  return {
    event: "arrival" as const,
    contributors: arrival.skipContributors,
    stop: last.to.name,
    line: last.route?.shortName || last.route?.longName || "",
  };
}

/** The next affected ride beyond the current leg. A through service has only one boarding. */
export function upcomingSkippedRide(
  itinerary: LiveItinerary,
  captures: readonly TransitLegCapture[],
  currentLegIndex: number,
) {
  for (let index = currentLegIndex + 1; index < itinerary.legs.length; index++) {
    const leg = itinerary.legs[index];
    if (!isTransitRide(leg) || leg?.interlineWithPrevious) continue;
    const skipped = skippedRideStop(itinerary, index, captures);
    if (skipped) return { ...skipped, legIndex: index };
  }
  return null;
}

/** A planned change is no longer possible if either ride skips a required stop. */
export function liveTransferFor(
  itinerary: LiveItinerary,
  captures: readonly TransitLegCapture[],
  legIndex: number,
): TransitTransfer | null {
  const transfer = nextTransferFor(itinerary.legs, legIndex);
  if (!transfer || skippedRideStop(itinerary, legIndex, captures, "riding")) return null;
  const nextIndex = itinerary.legs.indexOf(transfer.nextLeg);
  return skippedRideStop(itinerary, nextIndex, captures) ? null : transfer;
}

export type ConnectionRiskLevel = "ok" | "tight" | "missed";

export interface ConnectionRisk {
  /** Spare seconds after walking the transfer (negative = the change is missed). */
  bufferSeconds: number;
  level: ConnectionRiskLevel;
}

/**
 * Assess whether an onward connection is safe, tight, or missed: the spare time
 * between arriving on the current leg and the next leg's departure, minus the
 * transfer walk. Uses realtime arrival/departure times so a growing delay eats
 * the buffer live. Returns `ok` with a zero buffer when a time is unknown (can't
 * assess — don't alarm). Pure and unit-tested.
 */
export function connectionRisk(input: {
  currentArrivalMs: number;
  nextDepartureMs: number;
  transferWalkSeconds: number;
  tightThresholdSeconds?: number;
}): ConnectionRisk {
  const {
    currentArrivalMs,
    nextDepartureMs,
    transferWalkSeconds,
    tightThresholdSeconds = 120,
  } = input;
  if (!Number.isFinite(currentArrivalMs) || !Number.isFinite(nextDepartureMs)) {
    return { bufferSeconds: 0, level: "ok" };
  }
  const readyMs = currentArrivalMs + Math.max(0, transferWalkSeconds) * 1000;
  const bufferSeconds = Math.round((nextDepartureMs - readyMs) / 1000);
  const level: ConnectionRiskLevel =
    bufferSeconds < 0 ? "missed" : bufferSeconds < tightThresholdSeconds ? "tight" : "ok";
  return { bufferSeconds, level };
}

/**
 * The change after the ride `legIndex`, and whether the rider still makes it by
 * the times known now. Null when the rider changes nowhere, or when nothing
 * tells the times.
 */
export function onwardConnection(
  itinerary: LiveItinerary,
  captures: readonly TransitLegCapture[],
  legIndex: number,
  rideClockMs?: number,
  reachedAlightAtMs?: number,
) {
  const { legs } = itinerary;
  const transfer = liveTransferFor(itinerary, captures, legIndex);
  if (!transfer) return null;
  // A cancellation has its own warning, independent of the clock.
  if (legs[legIndex]?.cancelled || transfer.nextLeg.cancelled) return null;
  const expectedMs = expectedArrivalMs(itinerary, captures, legIndex);
  const arrivalMs = reachedAlightAtMs ?? expectedMs;
  const departureMs = expectedDepartureMs(itinerary, captures, legs.indexOf(transfer.nextLeg));
  if (arrivalMs === null || departureMs === null) return null;
  // Once the rider reaches the stop, time passing alone cannot undo a feasible change.
  const observedMs = reachedAlightAtMs ?? Math.max(arrivalMs, rideClockMs ?? arrivalMs);
  // A position fix during the advertised arrival minute can eat into the
  // margin, but cannot by itself turn a feasible change into a missed one.
  const latestArrivalMs = departureMs - transfer.walkSeconds * 1000;
  const withinArrivalMinute =
    expectedMs !== null &&
    expectedMs % 60_000 === 0 &&
    expectedMs <= latestArrivalMs &&
    observedMs >= expectedMs &&
    observedMs < Math.min(expectedMs + 60_000, departureMs);
  const risk = connectionRisk({
    currentArrivalMs: withinArrivalMinute ? Math.min(observedMs, latestArrivalMs) : observedMs,
    nextDepartureMs: departureMs,
    transferWalkSeconds: transfer.walkSeconds,
  });
  return { ...transfer, arrivalMs, risk };
}

/**
 * The tightest transfer in a planned itinerary, using SCHEDULED times (so it's a
 * plan-time robustness signal, not a live one): for each transit leg with an
 * onward change, the scheduled buffer minus the transfer walk. Returns the worst
 * non-ok risk, or null when every change has comfortable slack. A short
 * scheduled buffer is the one most likely to break if anything runs late.
 */
export function itineraryTransferRisk(
  legs: TripLeg[],
  tightThresholdSeconds = 180,
): ConnectionRisk | null {
  let worst: ConnectionRisk | null = null;
  for (const [i, leg] of legs.entries()) {
    if (leg.mode === "walking" || !leg.route) continue;
    const transfer = nextTransferFor(legs, i);
    if (!transfer) continue;
    const risk = connectionRisk({
      currentArrivalMs: new Date(leg.scheduledEndTime ?? leg.endTime).getTime(),
      nextDepartureMs: new Date(
        transfer.nextLeg.scheduledStartTime ?? transfer.nextLeg.startTime,
      ).getTime(),
      transferWalkSeconds: transfer.walkSeconds,
      tightThresholdSeconds,
    });
    if (risk.level !== "ok" && (!worst || risk.bufferSeconds < worst.bufferSeconds)) {
      worst = risk;
    }
  }
  return worst;
}

/**
 * The scheduled platform, but only when a realtime update has moved boarding to
 * a different track — i.e. both are known and they differ. Returns undefined
 * otherwise (no change, or one side unknown), which reads as "no platform
 * change to flag".
 */
export function changedFromPlatform(
  place: Pick<TransitPlace, "platformCode" | "scheduledPlatformCode">,
): string | undefined {
  const { platformCode, scheduledPlatformCode } = place;
  return platformChanged(scheduledPlatformCode, platformCode) ? scheduledPlatformCode : undefined;
}

/** An alert for the rest of the trip, and the leg it is about. */
export interface ActiveAlert {
  alert: ServiceAlert;
  leg: TripLeg;
}

/** Alerts are a provider's own. One that cannot be ranked or shown is none. */
function isServiceAlert(value: unknown): value is ServiceAlert {
  const { id, title, severity, description } = (value ?? {}) as Partial<ServiceAlert>;
  return (
    !!id &&
    typeof id === "string" &&
    !!title &&
    typeof title === "string" &&
    severity !== undefined &&
    Object.hasOwn(SEVERITY_PRIORITY, severity) &&
    (description == null || typeof description === "string")
  );
}

/**
 * The service alerts of the current and upcoming legs, each once and the most
 * severe first, for the alert banner and the voice guidance alike.
 */
export function collectActiveAlerts(legs: TripLeg[], currentLegIndex: number): ActiveAlert[] {
  const byId = new Map<string, ActiveAlert>();
  for (const leg of legs.slice(Math.max(0, currentLegIndex))) {
    for (const alert of Array.isArray(leg.alerts) ? leg.alerts : []) {
      if (!isServiceAlert(alert)) continue;
      const known = byId.get(alert.id);
      // The walk to a ride can carry the ride's alert too, but is not what it is about.
      if (!known || (!known.leg.route && leg.route)) byId.set(alert.id, { alert, leg });
    }
  }
  const priority = ({ alert }: ActiveAlert) => SEVERITY_PRIORITY[alert.severity];
  return [...byId.values()].sort((a, b) => priority(b) - priority(a));
}
