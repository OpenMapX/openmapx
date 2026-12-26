import {
  fittingAlternatives,
  type GroundFullSnapshot,
  type GroundMobileSession,
  type GroundProgressSnapshot,
  NATIVE_SNAPSHOT_VERSION,
  routeFingerprint,
} from "@openmapx/core/navigation";
import { wantsIncidents } from "../ground/groundHazards";
import { offerAcceptAtMs } from "../ground/groundRouteCheck";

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
 * holds. The original journey returns to the page for the arrival handoff.
 * Live reroute points and engine options stay with the session.
 *
 * Values are shared with the session rather than copied: a committed session
 * never changes, and a route that is the same object is the same route. The
 * bridge to the installed app's page serialises them anyway.
 *
 * Both shapes are the shared snapshot contract (`nativeSnapshot` in core), which
 * the page parses with its own, more tolerant schema.
 */

/** What moves with every fix, in both shapes. */
function groundProgressFields({
  connectivity,
  revision,
  sessionId,
  status,
  payload,
}: GroundMobileSession) {
  const { startPackage } = payload;
  const unknownAhead = payload.referencesFailed || startPackage.hazards?.incidentsMissing;
  return {
    version: NATIVE_SNAPSHOT_VERSION,
    sessionId,
    revision,
    routeFingerprint: routeFingerprint(startPackage.route.geometry),
    status,
    progress: payload.progress,
    weakGps: payload.weakGps,
    offRoute: payload.offRoute,
    coasting: payload.coasting,
    currentSpeedLimit: payload.currentSpeedLimit,
    activeAlert: payload.activeAlert ?? null,
    connectivity,
    liveDataUnavailable: connectivity === "offline" || unknownAhead === true,
    reroute: payload.reroute,
  };
}

export function groundFullSnapshot(session: GroundMobileSession): GroundFullSnapshot {
  const { payload } = session;
  const { startPackage } = payload;
  const { hazards, offer } = startPackage;
  const acceptAtMs = offerAcceptAtMs(payload);
  return {
    ...groundProgressFields(session),
    type: "full",
    kind: "ground",
    mode: startPackage.mode,
    ...(startPackage.journey && { journey: startPackage.journey }),
    ...(startPackage.parkingLeg && { parkingLeg: true }),
    route: startPackage.route,
    // The offered route goes first where one message cannot carry them all.
    alternatives: offer
      ? fittingAlternatives(startPackage.route, [
          offer.startPackage.route,
          ...startPackage.alternatives,
        ]).slice(1)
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
      wantsIncidents(payload) && {
        hazards: {
          incidents: hazards.incidents,
          incidentStatus: hazards.incidentStatus,
          incidentRevision: hazards.incidentRevision,
        },
      }),
    ...(offer && {
      offer: {
        offerId: offer.offerId,
        route: offer.startPackage.route,
        savedSeconds: offer.savedSeconds,
        ...(acceptAtMs !== null && { acceptAtMs }),
      },
    }),
    settings: startPackage.settings,
    locale: session.locale,
    units: session.units,
    permissionMode: session.permissionMode,
  };
}

export function groundProgressSnapshot(session: GroundMobileSession): GroundProgressSnapshot {
  return { ...groundProgressFields(session), type: "progress" };
}
