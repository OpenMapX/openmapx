import {
  continuingRideFor,
  expectedArrivalMs,
  parseTimeMs,
  selectLegPlatform,
  type TransitMobileSession,
} from "@openmapx/core/navigation";
import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { boundedName } from "../transit/transitCue";
import type { AlertTrigger, ScheduledNotification } from "./NotificationScheduler";
import { notificationIdFor } from "./notificationIds";

/**
 * The get-off backup.
 *
 * Speech can be missed — headphones out, a loud carriage, a phone call, a device
 * the operating system suspended. Missing your stop is the one transit failure a
 * rider cannot recover from quickly, so a scheduled local notification exists
 * independently of everything else: the operating system holds it, and it fires
 * whether or not this app's JavaScript is still running.
 *
 * Because it is a backup, it is deliberately conservative:
 *
 *  - it uses the *captured* stop times first, which were fetched while the
 *    connection worked, and the itinerary's own arrival when there is no capture;
 *  - it warns a few minutes before the arrival, however long the ride from the
 *    stop before is, and on a shorter hop not before that stop is left;
 *  - it schedules one alert, for the leg being ridden, under a stable identifier
 *    so a live update replaces rather than duplicates it;
 *  - it never schedules for a leg already finished, cancelled or in the past.
 */

/** How far before the expected arrival to warn, at most. */
export const ALIGHT_LEAD_MS = 3 * 60_000;
/** A trigger closer than this is not worth scheduling; it has effectively passed. */
export const MIN_LEAD_MS = 5_000;
/**
 * How soon to warn when the right moment is already over but the stop is still
 * ahead: long enough to hand the request to the operating system.
 */
export const CATCH_UP_DELAY_MS = 15_000;

export interface AlightAlert extends ScheduledNotification {
  legIndex: number;
}

interface LegLike {
  mode?: string;
  route?: unknown;
  tripId?: string;
  to?: { stopId?: string; name?: string; platformCode?: string };
  cancelled?: boolean;
  interlineWithPrevious?: boolean;
}

function legsOf(session: TransitMobileSession): LegLike[] {
  return ((session.payload.startPackage.itinerary as { legs?: LegLike[] }).legs ?? []) as LegLike[];
}

/**
 * When to warn, and when the ride reaches the stop.
 *
 * Once the train leaves the penultimate captured stop, the next stop is the
 * rider's. That alone says little on a long last hop, and nothing on a nonstop
 * ride, where the penultimate stop is the one the rider boarded at. So the
 * warning waits until the arrival is near as well.
 */
function triggerFor(
  { payload: { startPackage } }: TransitMobileSession,
  legIndex: number,
): { atMs: number; arrivalMs: number } | null {
  const { captures } = startPackage;
  const itinerary = startPackage.itinerary as unknown as TripItinerary;
  const arrivalMs = expectedArrivalMs(itinerary, captures, legIndex);
  if (arrivalMs === null) return null;
  const capture = captures.find((c) => c.legIndex === legIndex && c.status === "captured");
  const penultimate = capture?.stops.at(-2);
  const leftMs =
    parseTimeMs(penultimate?.expectedDeparture) ?? parseTimeMs(penultimate?.scheduledDeparture);
  const leadMs = arrivalMs - ALIGHT_LEAD_MS;
  return {
    atMs: leftMs !== null && leftMs < arrivalMs ? Math.max(leftMs, leadMs) : leadMs,
    arrivalMs,
  };
}

/** Stable across a live update, so a new expected time replaces the alert rather than adding one. */
function alertIdFor(session: TransitMobileSession, legIndex: number): string {
  return notificationIdFor(
    session.sessionId,
    "alight",
    `${session.payload.startPackage.itineraryFingerprint}:${legIndex}`,
  );
}

export interface AlightAlertCopy {
  title: (stop: string) => string;
  body: (stop: string, platform?: string) => string;
}

/**
 * Computes the one alert this session should currently hold, or nothing.
 *
 * The sentences are the session's own. Only the names of the stop and the platform
 * come with the trip, which the page supplied, and they are bounded: a scheduler
 * that accepted arbitrary text would let the page post any notification it liked
 * under the app's name.
 *
 * `delivered` is the alert the rider has already received, if any.
 */
export function computeAlightAlert(
  session: TransitMobileSession,
  nowMs: number,
  copy: AlightAlertCopy,
  pending: readonly AlertTrigger[] = [],
  delivered?: AlertTrigger,
): AlightAlert | null {
  if (session.status !== "active" && session.status !== "preparing") return null;

  const { tickState } = session.payload;
  if (tickState.phase !== "riding") return null;

  const legs = legsOf(session);
  let legIndex = tickState.currentLegIndex;
  if (legs[legIndex]?.cancelled) return null;
  // A vehicle that continues as the next ride is left only at the end of that one.
  while (continuingRideFor(legs, legIndex)) legIndex += 1;
  const leg = legs[legIndex];
  if (!leg) return null;
  // Only a ride has a stop to miss; a walk does not.
  if (leg.mode === "walking" || !leg.route) return null;

  const stop = boundedName(leg.to?.name);
  if (!stop) return null;

  const trigger = triggerFor(session, legIndex);
  if (!trigger) return null;
  const { arrivalMs } = trigger;
  if (nowMs >= arrivalMs) return null;
  if (nowMs >= session.expiresAtMs || trigger.atMs >= session.expiresAtMs) return null;

  const { itinerary, captures } = session.payload.startPackage;
  const { code, skipped } = selectLegPlatform(itinerary, leg, legIndex, captures, "arrival");
  if (skipped) return null;
  const platform = boundedName(code, 64);

  const alert: AlightAlert = {
    id: alertIdFor(session, legIndex),
    category: "alight",
    legIndex,
    triggerAtMs: trigger.atMs,
    title: copy.title(stop),
    body: copy.body(stop, platform ?? undefined),
  };
  // A shift smaller than the scheduling floor keeps the actual alarm time. A fix
  // may arrive after the latest estimate, or while Android is still to deliver
  // an inexact alarm, which is worth waiting for until the stop is reached.
  const heldMs = pending.find((entry) => entry.alertId === alert.id)?.triggerAtMs;
  if (heldMs !== undefined && heldMs < arrivalMs && Math.abs(heldMs - trigger.atMs) < MIN_LEAD_MS)
    return heldMs < session.expiresAtMs ? { ...alert, triggerAtMs: heldMs } : null;
  // An arrival that slips a minute at a time must not repeat the warning with
  // every estimate. Only one that moved on by a whole lead makes it stale.
  if (
    delivered?.alertId === alert.id &&
    delivered.triggerAtMs !== undefined &&
    trigger.atMs < delivered.triggerAtMs + ALIGHT_LEAD_MS
  )
    return null;
  if (trigger.atMs - nowMs >= MIN_LEAD_MS) return alert;

  // Nothing has warned of this stop although its moment is over: boarding was
  // confirmed late, the arrival came forward, a cancellation was taken back or
  // another stop became the one to get off at.
  const catchUpMs = nowMs + CATCH_UP_DELAY_MS;
  const triggerAtMs = Math.min(heldMs ?? catchUpMs, catchUpMs);
  return triggerAtMs < arrivalMs ? { ...alert, triggerAtMs } : null;
}

/**
 * Whether a new alert changes the delivery time or identity of what is held.
 *
 * Rescheduling on every tick would cancel and re-add an operating-system request
 * once a second, which some platforms rate-limit and all of them treat as churn.
 * `computeAlightAlert` keeps the held time through small shifts, so any
 * difference left here is meant.
 */
export function alertHasChanged(
  current: AlertTrigger | undefined,
  next: AlightAlert | null,
): boolean {
  if (!current && !next) return false;
  if (!current || !next) return true;
  return current.alertId !== next.id || current.triggerAtMs !== next.triggerAtMs;
}
