import { continuingRideFor, type TransitMobileSession } from "@openmapx/core/navigation";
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
 *    connection worked, and falls back to the itinerary's own arrival minus a
 *    few minutes only when there is no capture;
 *  - it schedules one alert, for the leg being ridden, under a stable identifier
 *    so a live update replaces rather than duplicates it;
 *  - it never schedules for a leg already finished, cancelled or in the past.
 */

/** How far before the itinerary's arrival to warn, when no capture exists. */
export const SCHEDULE_FALLBACK_LEAD_MS = 3 * 60_000;
/** A trigger closer than this is not worth scheduling; it has effectively passed. */
export const MIN_LEAD_MS = 5_000;
/** Allow a pending inexact alarm to finish, without retaining it into the next stop. */
const DELIVERY_GRACE_MS = 30_000;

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
  interlineWithPrevious?: boolean;
}

function legsOf(session: TransitMobileSession): LegLike[] {
  return ((session.payload.startPackage.itinerary as { legs?: LegLike[] }).legs ?? []) as LegLike[];
}

function parseTime(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * When to warn, and on what evidence.
 *
 * The penultimate captured stop's departure is the best signal available: once
 * the train leaves it, the next stop is the rider's. Without a capture the plan's
 * own arrival is all there is, and the wording says so.
 */
function triggerFor(
  session: TransitMobileSession,
  leg: LegLike,
  legIndex: number,
): { atMs: number; basis: AlightAlert["basis"] } | null {
  const capture = session.payload.startPackage.captures.find(
    (entry) => entry.legIndex === legIndex,
  );

  const penultimate = capture?.status === "captured" ? capture.stops.at(-2) : undefined;
  if (penultimate) {
    const atMs =
      parseTime(penultimate.expectedDeparture) ?? parseTime(penultimate.scheduledDeparture);
    if (atMs !== null) return { atMs, basis: "captured" };
  }

  const arrivalMs = parseTime(leg.endTime) ?? parseTime(leg.scheduledEndTime);
  if (arrivalMs === null) return null;
  return { atMs: arrivalMs - SCHEDULE_FALLBACK_LEAD_MS, basis: "schedule" };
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
 */
export function computeAlightAlert(
  session: TransitMobileSession,
  nowMs: number,
  copy: AlightAlertCopy,
  pending: readonly AlertTrigger[] = [],
): AlightAlert | null {
  if (!session.payload.startPackage.settings.alightAlertsEnabled) return null;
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

  const trigger = triggerFor(session, leg, legIndex);
  if (!trigger) return null;
  if (nowMs >= session.expiresAtMs || trigger.atMs >= session.expiresAtMs) return null;

  const platform = boundedName(leg.to?.platformCode, 64);

  const alert: AlightAlert = {
    // Stable across a live update, so a new expected time replaces the alert
    // rather than adding a second one.
    id: notificationIdFor(
      session.sessionId,
      "alight",
      `${session.payload.startPackage.itineraryFingerprint}:${legIndex}`,
    ),
    category: "alight",
    legIndex,
    basis: trigger.basis,
    triggerAtMs: trigger.atMs,
    title: copy.title(stop),
    body: copy.body(stop, trigger.basis, platform ?? undefined),
  };
  // Insignificant shifts keep the actual alarm time. A fix may arrive after
  // the latest estimate, or while Android is still delivering an inexact
  // alarm. Only an existing matching request qualifies for that grace.
  const held = pending.find((entry) => !alertHasChanged(entry, alert));
  if (held?.triggerAtMs !== undefined) {
    if (held.triggerAtMs + DELIVERY_GRACE_MS <= nowMs || held.triggerAtMs >= session.expiresAtMs)
      return null;
    return { ...alert, triggerAtMs: held.triggerAtMs };
  }
  return trigger.atMs - nowMs >= MIN_LEAD_MS ? alert : null;
}

/**
 * Whether a new alert changes the delivery time or identity of what is held.
 *
 * Rescheduling on every tick would cancel and re-add an operating-system request
 * once a second, which some platforms rate-limit and all of them treat as churn.
 */
export function alertHasChanged(
  current: AlertTrigger | undefined,
  next: AlightAlert | null,
): boolean {
  if (!current && !next) return false;
  if (!current || !next) return true;
  if (current.alertId !== next.id || current.triggerAtMs === undefined) return true;
  // A shift smaller than the scheduling floor is not worth a round trip.
  return Math.abs(current.triggerAtMs - next.triggerAtMs) >= MIN_LEAD_MS;
}
