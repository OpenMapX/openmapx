import {
  freshNavTickState,
  type GroundMobileSession,
  type GroundNavigationStartPackage,
  type NavProgress,
  navOptionsForMode,
  processFix,
  type Route,
  routeStopWaypointPositions,
} from "@openmapx/core/navigation";
import type { SessionMutation } from "../sessionStore";
import { type GroundPackageError, routeIdFor, validateGroundStartPackage } from "./groundSession";

/**
 * Replacing the route a session is following.
 *
 * One shape covers all three ways it happens — the user picks a captured
 * alternative, adds a stop and gets a freshly planned route, or a reroute
 * returns one — because they differ only in where the route came from, and
 * treating them differently is how one of them ends up resetting less than it
 * should.
 *
 * The rule that makes replacement safe: **everything indexed by geometry resets
 * together.** Progress, the off-route score, the step gate, the coasting anchor,
 * the current speed limit and the cue namespace all describe positions along a
 * specific line. Carrying any of them onto a new line would place the user
 * somewhere they are not.
 */

export type GroundReplacementResult =
  | { ok: true; startPackage: GroundNavigationStartPackage }
  | { ok: false; code: GroundPackageError | "mode-changed" | "not-active" };

export function validateGroundReplacement(
  session: GroundMobileSession,
  replacement: unknown,
): GroundReplacementResult {
  if (session.status !== "active" && session.status !== "preparing") {
    return { ok: false, code: "not-active" };
  }

  const validated = validateGroundStartPackage(replacement);
  if (!validated.ok) return { ok: false, code: validated.code };

  // Changing mode mid-session would change the location cadence, the off-route
  // sensitivity and the voice schedule at once. That is a new session, not a
  // replacement.
  if (validated.startPackage.mode !== session.payload.startPackage.mode) {
    return { ok: false, code: "mode-changed" };
  }

  return validated;
}

/**
 * A stay belongs to the journey. Reproject the last fix for the new arrival
 * estimate without carrying over the old line's position, step gate or cues.
 */
function progressDuringStay(
  { payload, lastAcceptedFix }: GroundMobileSession,
  { journey, destinationWaypoints, route, mode }: GroundNavigationStartPackage,
) {
  const previous = payload.progress as unknown as NavProgress | null;
  if (!previous?.stays || !journey?.schedules || !lastAcceptedFix) return null;
  // Changes to the stops ahead leave the visited part of the journey intact.
  const stays = previous.stays.filter(({ index }) => {
    const before = payload.startPackage.journey?.waypoints[index];
    const after = journey.waypoints[index];
    return (
      journey.schedules?.[index] &&
      before &&
      after &&
      before.lng === after.lng &&
      before.lat === after.lat
    );
  });
  const last = stays.at(-1);
  if (!last) return null;
  const { progress } = processFix(
    route as unknown as Route,
    lastAcceptedFix,
    freshNavTickState(),
    navOptionsForMode(mode),
  );
  if (!progress) return null;
  // A reroute omits visited stops but a selected alternative can still list
  // them. Restore the visit on this line without marking any new ones.
  const first = journey.waypoints.length - (destinationWaypoints.length - 1);
  const stop =
    last.index < first
      ? undefined
      : routeStopWaypointPositions(route.geometry, destinationWaypoints)[last.index - first];
  return { ...progress, visitedMeters: stop?.alongMeters ?? 0, stays };
}

/**
 * Commits the new route and resets every value that belonged to the old one.
 *
 * The cue ledger is deliberately *not* cleared: its entries are namespaced by
 * route fingerprint, so entries for the old route are already unreachable, and
 * keeping them costs nothing while clearing them would lose the arrival and
 * off-route events the page may not have acknowledged yet.
 *
 * The last accepted fix stays as well: it is where the traveller was, whatever
 * the route, and older fixes must not follow it.
 *
 * Settings belong to the session, not to the route. A reroute carries the ones
 * from when it was requested, which the user may have changed since.
 */
export function applyGroundReplacement(
  session: GroundMobileSession,
  startPackage: GroundNavigationStartPackage,
  nowMs: number,
): SessionMutation<GroundMobileSession> {
  const revision = session.revision + 1;
  const progress = progressDuringStay(session, startPackage);
  const next: GroundMobileSession = {
    ...session,
    revision,
    updatedAtMs: nowMs,
    payload: {
      startPackage: {
        ...startPackage,
        routeId: routeIdFor(session.sessionId, revision),
        settings: { ...session.payload.startPackage.settings },
      },
      tickState: {
        offRouteScore: 0,
        lastRerouteAtMs: session.payload.tickState.lastRerouteAtMs,
        rerouteBackoffMs: session.payload.tickState.rerouteBackoffMs,
        spokenCues: [],
        ...(progress && { visitedMeters: progress.visitedMeters }),
      },
      progress,
      weakGps: false,
      offRoute: false,
      coasting: false,
      currentSpeedLimit: null,
      reroute: { status: "idle", attempts: session.payload.reroute.attempts },
      // Reroutes in the last minutes still count against the churn guard,
      // whichever route they produced.
      ...(session.payload.rerouteChurn ? { rerouteChurn: session.payload.rerouteChurn } : {}),
      // The new route is as good as any the router would plan now.
      routeCheckedAtMs: nowMs,
    },
  };

  return {
    session: next,
    effects: [{ kind: "publish-snapshot", immediate: true }],
  };
}
