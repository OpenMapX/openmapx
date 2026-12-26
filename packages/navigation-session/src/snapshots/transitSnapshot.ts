import {
  NATIVE_SNAPSHOT_VERSION,
  prepareTransitProgress,
  stripTransitSecretsForSnapshot,
  type TransitFullSnapshot,
  type TransitMobileSession,
  type TransitProgressSnapshot,
  transitProgressFromTick,
} from "@openmapx/core/navigation";
import { alertHasChanged, computeAlightAlert } from "../alerts/AlightAlertPolicy";
import { alightAlertCopy } from "../alerts/alightAlertCopy";
import type { NavigationSessionStore } from "../sessionStore";
import { shownRefreshStatus } from "../transit/refreshState";

/**
 * What the page is told about a transit session.
 *
 * The rotating refresh token is the value this file exists to keep out. Only
 * the session uses it; it must not reach a screen, a diagnostic, a notification
 * row or an error string. So the projection strips it
 * rather than assembling around it: an allowlist would leak the first time the
 * server moved the field, and a session's itinerary is server-shaped.
 */

function liveStatus(session: TransitMobileSession) {
  return {
    refresh: shownRefreshStatus(session.payload.refresh),
    // Whether a token exists, never what it is. The page needs to know live data
    // is possible; it has no use for the value and no business holding it.
    hasLiveToken: session.payload.refreshToken !== null,
  };
}

type AlertAvailability = TransitFullSnapshot["alightAlertAvailability"];

/** Both command responses and unsolicited snapshots read the same receipts. */
export async function alightAvailability(
  session: TransitMobileSession,
  repository: NavigationSessionStore,
  nowMs: number,
): Promise<AlertAvailability> {
  if (!session.payload.startPackage.settings.alightAlertsEnabled) return "disabled";
  if (session.status !== "active" || session.payload.tickState.phase !== "riding")
    return "unavailable";
  const confirmed = (await repository.listScheduledAlerts(session.sessionId)).filter(
    (entry) => entry.state === "scheduled" && entry.triggerAtMs > nowMs,
  );
  const desired = computeAlightAlert(session, nowMs, alightAlertCopy(session.locale), confirmed);
  return desired &&
    confirmed.some((row) => row.legIndex === desired.legIndex && !alertHasChanged(row, desired))
    ? "scheduled"
    : "unavailable";
}

export function transitFullSnapshot(
  session: TransitMobileSession,
  availability: AlertAvailability,
): TransitFullSnapshot {
  const { startPackage, tickState } = session.payload;
  return {
    version: NATIVE_SNAPSHOT_VERSION,
    type: "full",
    sessionId: session.sessionId,
    revision: session.revision,
    status: session.status,
    kind: "transit",
    itineraryFingerprint: startPackage.itineraryFingerprint,
    ...(startPackage.journey && { journey: structuredClone(startPackage.journey) }),
    itinerary: stripTransitSecretsForSnapshot(structuredClone(startPackage.itinerary)),
    captures: stripTransitSecretsForSnapshot(structuredClone(startPackage.captures)),
    transitReplanOptions: stripTransitSecretsForSnapshot(startPackage.replanOptions ?? null),
    currentLegIndex: tickState.currentLegIndex,
    currentWalkStepIndex: tickState.currentWalkStepIndex,
    phase: tickState.phase,
    confidence: session.payload.confidence,
    // Spread into a plain record, which is what the snapshot carries.
    transitProgress: {
      ...structuredClone(
        session.payload.progress ??
          transitProgressFromTick(
            {
              ...tickState,
              ...(session.lastAcceptedFix ? { lastAcceptedFix: session.lastAcceptedFix } : {}),
            },
            prepareTransitProgress(startPackage.itinerary as never),
          ),
      ),
    },
    settings: structuredClone(startPackage.settings),
    locale: session.locale,
    units: session.units,
    connectivity: session.connectivity,
    permissionMode: session.permissionMode,
    liveStatus: liveStatus(session),
    alightAlertAvailability: availability,
  };
}

export function transitProgressSnapshot(session: TransitMobileSession): TransitProgressSnapshot {
  const { tickState } = session.payload;
  return {
    version: NATIVE_SNAPSHOT_VERSION,
    type: "progress",
    sessionId: session.sessionId,
    revision: session.revision,
    itineraryFingerprint: session.payload.startPackage.itineraryFingerprint,
    status: session.status,
    currentLegIndex: tickState.currentLegIndex,
    currentWalkStepIndex: tickState.currentWalkStepIndex,
    phase: tickState.phase,
    confidence: session.payload.confidence,
    transitProgress: structuredClone(session.payload.progress),
    connectivity: session.connectivity,
    liveStatus: liveStatus(session),
  };
}
