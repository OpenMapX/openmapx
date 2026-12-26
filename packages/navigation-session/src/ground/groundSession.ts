import {
  type GroundMobileSession,
  type GroundNavigationStartPackage,
  groundStartPackageSchema,
  MOBILE_NAVIGATION_SESSION_MAX_AGE_MS,
  MOBILE_NAVIGATION_SESSION_SCHEMA_VERSION,
} from "@openmapx/core/navigation";
import type { LocationProfileKind } from "../location/profileKinds";

/**
 * Turning a captured route into a trip session.
 *
 * Everything the engine needs must survive here, and nothing it does not need
 * may. Two rules follow from that:
 *
 *  - **Validate before persisting, and before prompting.** A route with one
 *    geometry point or a mode the engine cannot guide is refused up front, so
 *    the user is never asked for location access for a session that could not
 *    have run.
 *  - **Prepared indexes are caches, not state.** A route matcher and its
 *    cumulative distances are derived from the geometry and rebuilt in
 *    microseconds; persisting them would bloat every write and, worse, let a
 *    stale index outlive the route it indexes.
 */

export type GroundPackageError = "invalid-package" | "mode-mismatch" | "invalid-alternative";

export type GroundPackageResult =
  | { ok: true; startPackage: GroundNavigationStartPackage }
  | { ok: false; code: GroundPackageError };

/**
 * Validates a captured package beyond what the wire schema can express.
 *
 * The schema checks shape; this checks coherence — that the route's own mode
 * agrees with the requested one and that alternatives are alternatives *for
 * this journey*.
 */
export function validateGroundStartPackage(value: unknown): GroundPackageResult {
  const parsed = groundStartPackageSchema.safeParse(value);
  if (!parsed.success) return { ok: false, code: "invalid-package" };
  const startPackage = parsed.data;

  const { route } = startPackage;
  if (route.mode !== startPackage.mode) return { ok: false, code: "mode-mismatch" };

  for (const alternative of startPackage.alternatives) {
    // An alternative for a different mode is not an alternative for this
    // journey; following it would silently change how the user is guided.
    if (alternative.mode !== startPackage.mode) return { ok: false, code: "invalid-alternative" };
  }

  return { ok: true, startPackage };
}

/** Which qualified location cadence a mode asks the operating system for. */
export function locationProfileForMode(
  mode: GroundNavigationStartPackage["mode"],
): LocationProfileKind {
  return mode;
}

/** The id of the route a session got with this revision. */
export function routeIdFor(sessionId: string, revision: number): string {
  return `${sessionId}:route:${revision}`;
}

export interface GroundSessionIdentity {
  sessionId: string;
  locale: "en" | "de";
  units: "metric" | "imperial";
  permissionMode: "background" | "foreground-only";
}

/**
 * Builds revision 1 of a ground session.
 *
 * The package is deep-copied, so a caller that keeps mutating the object it
 * passed cannot reach into persisted state afterwards.
 */
export function createGroundPreparingSession(
  startPackage: GroundNavigationStartPackage,
  identity: GroundSessionIdentity,
  nowMs: number,
): GroundMobileSession {
  return {
    schemaVersion: MOBILE_NAVIGATION_SESSION_SCHEMA_VERSION,
    sessionId: identity.sessionId,
    revision: 1,
    status: "preparing",
    startedAtMs: nowMs,
    updatedAtMs: nowMs,
    expiresAtMs: nowMs + MOBILE_NAVIGATION_SESSION_MAX_AGE_MS,
    locale: identity.locale,
    units: identity.units,
    connectivity: "unknown",
    permissionMode: identity.permissionMode,
    cueLedger: { spoken: [], events: [] },
    kind: "ground",
    payload: {
      startPackage: {
        ...structuredClone(startPackage),
        routeId: routeIdFor(identity.sessionId, 1),
      },
      tickState: {
        offRouteScore: 0,
        lastRerouteAtMs: null,
        rerouteBackoffMs: 0,
        spokenCues: [],
      },
      progress: null,
      weakGps: false,
      offRoute: false,
      coasting: false,
      currentSpeedLimit: null,
      reroute: { status: "idle", attempts: 0 },
    },
  };
}
