import type { TransitMobileSession } from "@openmapx/core/navigation";
import type {
  AlertTrigger,
  ScheduledNotification,
} from "../../notifications/NotificationScheduler";
import { notificationIdFor } from "../../notifications/notificationIds";
import { boundedName } from "./transitCue";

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
  /** Whether the time came from captured stop data or from the plan alone. */
  basis: "captured" | "schedule";
}

interface LegLike {
  mode?: string;
  route?: unknown;
  to?: { name?: string; platformCode?: string };
  endTime?: string;
  scheduledEndTime?: string;
  cancelled?: boolean;
}

function legsOf(session: TransitMobileSession): LegLike[] {
  return ((session.payload.startPackage.itinerary as { legs?: LegLike[] }).legs ?? []) as LegLike[];
}

function parseTime(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

/** When the server planned or last refreshed an itinerary. */
export function itineraryTimeMs(itinerary: unknown): number | null {
  const { refreshedAt, plannedAt } = itinerary as { refreshedAt?: string; plannedAt?: string };
  return parseTime(refreshedAt ?? plannedAt);
}

/**
 * When to warn, and on what evidence.
 *
 * Once the train leaves the penultimate captured stop, the next stop is the
 * rider's. That alone says little on a long last hop, and nothing on a nonstop
 * ride, where the penultimate stop is the one the rider boarded at. So the
 * warning waits until the arrival is near as well.
 */
function triggerFor(
  session: TransitMobileSession,
  leg: LegLike,
  legIndex: number,
): { atMs: number; arrivalMs: number; basis: AlightAlert["basis"] } | null {
  const capture = session.payload.startPackage.captures.find(
    (entry) => entry.legIndex === legIndex,
  );
  const stops = capture?.status === "captured" ? capture.stops : [];
  const last = stops.at(-1);
  const penultimate = stops.at(-2);

  // Itinerary and stops are renewed by separate requests, and either can fail:
  // the arrival comes from whichever is newer.
  const stopsAreCurrent =
    (capture?.capturedAtMs ?? 0) >= (itineraryTimeMs(session.payload.startPackage.itinerary) ?? 0);
  const arrivalMs =
    (stopsAreCurrent ? parseTime(last?.expectedArrival) : null) ??
    parseTime(leg.endTime) ??
    parseTime(last?.scheduledArrival) ??
    parseTime(leg.scheduledEndTime);
  if (arrivalMs === null) return null;
  const leftMs =
    parseTime(penultimate?.expectedDeparture) ?? parseTime(penultimate?.scheduledDeparture);
  const departureMs = leftMs !== null && leftMs < arrivalMs ? leftMs : null;

  const atMs = Math.max(departureMs ?? 0, arrivalMs - ALIGHT_LEAD_MS);
  // Boarding can be confirmed after that moment, on a short hop or a late tap.
  const catchUpMs = session.payload.tickState.legEnteredAtMs + CATCH_UP_DELAY_MS;
  return {
    atMs: atMs < catchUpMs && catchUpMs < arrivalMs ? catchUpMs : atMs,
    arrivalMs,
    basis: departureMs === null ? "schedule" : "captured",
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
  body: (stop: string, basis: AlightAlert["basis"], platform?: string) => string;
}

/**
 * Computes the one alert this session should currently hold, or nothing.
 *
 * Content is composed here from the validated itinerary, never from anything a
 * bridge command supplied — a scheduler that accepted arbitrary text would let
 * the page post any notification it liked under the app's name.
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
  if (!session.payload.startPackage.settings.alightAlertsEnabled) return null;
  if (session.status !== "active" && session.status !== "preparing") return null;

  const { tickState } = session.payload;
  if (tickState.phase !== "riding") return null;

  const legIndex = tickState.currentLegIndex;
  const leg = legsOf(session)[legIndex];
  if (!leg) return null;
  // Only a ride has a stop to miss; a walk does not.
  if (leg.mode === "walking" || !leg.route) return null;
  if (leg.cancelled) return null;

  const stop = boundedName(leg.to?.name);
  if (!stop) return null;

  const trigger = triggerFor(session, leg, legIndex);
  if (!trigger) return null;
  const { arrivalMs } = trigger;
  if (nowMs >= arrivalMs) return null;
  if (nowMs >= session.expiresAtMs || trigger.atMs >= session.expiresAtMs) return null;

  const platform = boundedName(leg.to?.platformCode, 64);

  const alert: AlightAlert = {
    id: alertIdFor(session, legIndex),
    category: "alight",
    legIndex,
    basis: trigger.basis,
    triggerAtMs: trigger.atMs,
    title: copy.title(stop),
    body: copy.body(stop, trigger.basis, platform ?? undefined),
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

  // A live update can bring the arrival forward past the warning still pending,
  // or make an earlier stop the one to warn of.
  const catchUpMs = nowMs + CATCH_UP_DELAY_MS;
  const warned = pending.some(({ alertId }) =>
    legsOf(session).some((_, index) => alertId === alertIdFor(session, index)),
  );
  if (!warned) return null;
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
