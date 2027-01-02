import {
  fittingAlternatives,
  type GroundFullSnapshot,
  type GroundMobileSession,
  type GroundProgressSnapshot,
  type MeasuredSpeed,
} from "@openmapx/core/navigation";
import { activeAlertOf, unexpired, wantsIncidents } from "../ground/groundHazards";
import { shownSharing } from "../tripSharing";

/**
 * What the page is told about a ground session.
 *
 * Two shapes, because they answer different questions. A **full** snapshot says
 * "here is everything, start from this" and carries the route; a **progress**
 * snapshot says "you already have the route, here is where the user now is" and
 * carries only the values that change every second. Sending geometry at 1 Hz
 * would be pointless traffic; sending only deltas after a reload would leave the
 * page rendering nothing.
 *
 * Neither carries the raw last fix. The page needs the *snapped* position to
 * draw a puck on a route, and it is already inside `progress`; the raw
 * coordinate adds nothing it can use and is the most sensitive value the session
 * holds. Only beside the route does `progress` tell where the traveller really
 * is, as the puck then belongs there. The original journey returns to the page for
 * the arrival handoff. Live reroute points and engine options stay with the
 * session.
 *
 * Values are shared with the session rather than copied: a committed session
 * never changes, and a route that is the same object is the same route. The
 * bridge to the installed app's page serialises them anyway.
 *
 * Both shapes are the shared snapshot contract (`nativeSnapshot` in core), which
 * the page parses with its own, more tolerant schema.
 */

/** Receivers leave the speed out, or report a negative one, when they do not know it. */
function measuredSpeedOf({ lastAcceptedFix }: GroundMobileSession): MeasuredSpeed | null {
  const { speed, timestampMs: atMs } = lastAcceptedFix ?? {};
  return speed != null && speed >= 0 && atMs !== undefined ? { mps: speed, atMs } : null;
}

/** What moves with every fix, in both shapes. */
function groundProgressFields(session: GroundMobileSession, nowMs: number) {
  const { connectivity, revision, sessionId, status, payload } = session;
  const { startPackage, reroute } = payload;
  const unknownAhead = payload.referencesFailed || startPackage.hazards?.incidentsMissing;
  return {
    kind: "ground" as const,
    sessionId,
    revision,
    routeId: startPackage.routeId,
    status,
    progress: payload.progress,
    weakGps: payload.weakGps,
    offRoute: payload.offRoute,
    coasting: payload.coasting,
    currentSpeedLimit: payload.currentSpeedLimit,
    measuredSpeed: measuredSpeedOf(session),
    activeAlert: activeAlertOf(session, nowMs),
    connectivity,
    // Nothing is ever asked about a track.
    liveDataUnavailable:
      !startPackage.followsTrack && (connectivity === "offline" || unknownAhead === true),
    reroute: {
      status: reroute.status,
      lastFailureCode: reroute.lastFailureCode,
      nextAttemptAtMs: reroute.nextAttemptAtMs,
    },
    ...shownSharing(session),
  };
}

/**
 * Unless the trip runs `inPage`, one message has to carry the snapshot. What has
 * run out at `nowMs` is not in it.
 */
export function groundFullSnapshot(
  session: GroundMobileSession,
  inPage = false,
  nowMs = Date.now(),
): GroundFullSnapshot {
  const { payload } = session;
  const { startPackage } = payload;
  const { hazards, offer } = startPackage;
  return {
    ...groundProgressFields(session, nowMs),
    type: "full",
    mode: startPackage.mode,
    units: session.units,
    ...(startPackage.journey && { journey: startPackage.journey }),
    ...(startPackage.parkingLeg && { parkingLeg: true }),
    ...(startPackage.followsTrack && { followsTrack: true }),
    route: startPackage.route,
    // The offered route goes first where one message cannot carry them all.
    alternatives: offer
      ? fittingAlternatives(
          startPackage.route,
          [offer.startPackage.route, ...startPackage.alternatives],
          inPage,
        ).slice(1)
      : startPackage.alternatives,
    ...(startPackage.routeProvider && { routeProvider: startPackage.routeProvider }),
    routeSelectionIntent: startPackage.routeSelectionIntent,
    ...(startPackage.roadConditionImpact && {
      roadConditionImpact: startPackage.roadConditionImpact,
    }),
    ...(startPackage.signalsAlong && { signalsAlong: startPackage.signalsAlong }),
    ...(startPackage.routeCountries && { routeCountries: startPackage.routeCountries }),
    ...(startPackage.approachWayIds && { approachWayIds: startPackage.approachWayIds }),
    namesLandmarks: !!startPackage.landmarkReferences,
    ...(startPackage.timing && { timing: startPackage.timing }),
    ...(hazards &&
      wantsIncidents(payload) && { hazards: { incidents: unexpired(hazards.incidents, nowMs) } }),
    ...(offer && {
      offer: {
        offerId: offer.offerId,
        route: offer.startPackage.route,
        savedSeconds: offer.savedSeconds,
      },
    }),
    // The first point is where the route starts.
    stopCount: Math.max(1, startPackage.destinationWaypoints.length - 1),
  };
}

export function groundProgressSnapshot(
  session: GroundMobileSession,
  nowMs = Date.now(),
): GroundProgressSnapshot {
  return { ...groundProgressFields(session, nowMs), type: "progress" };
}
