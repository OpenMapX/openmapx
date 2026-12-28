import {
  prepareTransitProgress,
  stripTransitSecretsForSnapshot,
  type TransitFullSnapshot,
  type TransitMobileSession,
  type TransitProgressSnapshot,
  transitProgressFromTick,
} from "@openmapx/core/navigation";
import { shownRefreshStatus } from "../transit/refreshState";
import { shownSharing } from "../tripSharing";

/**
 * What the page is told about a transit session.
 *
 * The rotating refresh token is the value this file exists to keep out. Only
 * the session uses it; it must not reach a screen, a diagnostic, a notification
 * row or an error string. So the projection strips it
 * rather than assembling around it: an allowlist would leak the first time the
 * server moved the field, and a session's itinerary is server-shaped.
 */

/** What moves with every fix, in both shapes. */
function transitProgressFields(session: TransitMobileSession) {
  const { startPackage, tickState, refresh, refreshToken } = session.payload;
  const { legs } = startPackage.itinerary as { legs?: { route?: unknown }[] };
  // On the last walk there is no departure or arrival left that could be late.
  const rideIndex =
    legs?.findIndex(({ route }, i) => i >= tickState.currentLegIndex && !!route) ?? -1;
  // A transfer or an undo can change the ride between polls, including while
  // a request is in flight. Its warning travels with the ride.
  const missing =
    !refreshToken &&
    (refresh.refreshedLegIndices
      ? !refresh.refreshedLegIndices.includes(rideIndex)
      : startPackage.captures.some((c) => c.legIndex === rideIndex && c.status === "missing"));
  return {
    kind: "transit" as const,
    sessionId: session.sessionId,
    revision: session.revision,
    itineraryFingerprint: startPackage.itineraryFingerprint,
    status: session.status,
    connectivity: session.connectivity,
    liveStatus: {
      refresh:
        rideIndex < 0
          ? ("ready" as const)
          : shownRefreshStatus(missing ? { ...refresh, outdated: true } : refresh),
      // Whether a token exists, never what it is.
      itineraryLive: refreshToken !== null,
    },
    ...shownSharing(session),
  };
}

export function transitFullSnapshot(session: TransitMobileSession): TransitFullSnapshot {
  const { startPackage, tickState, progress } = session.payload;
  return {
    ...transitProgressFields(session),
    type: "full",
    ...(startPackage.journey && { journey: startPackage.journey }),
    itinerary: stripTransitSecretsForSnapshot(startPackage.itinerary),
    captures: stripTransitSecretsForSnapshot(startPackage.captures),
    transitReplanOptions: stripTransitSecretsForSnapshot(startPackage.replanOptions ?? null),
    // Spread into a plain record, which is what the snapshot carries.
    transitProgress: {
      ...(progress ??
        transitProgressFromTick(
          {
            ...tickState,
            ...(session.lastAcceptedFix ? { lastAcceptedFix: session.lastAcceptedFix } : {}),
          },
          prepareTransitProgress(startPackage.itinerary as never),
        )),
    },
  };
}

export function transitProgressSnapshot(session: TransitMobileSession): TransitProgressSnapshot {
  return {
    ...transitProgressFields(session),
    type: "progress",
    transitProgress: session.payload.progress,
  };
}
