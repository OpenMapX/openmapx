import {
  appendCountrySpans,
  cumulativeDistances,
  type GroundMobileSession,
  type GuidedRoute,
  type MobileNavigationSession,
  routeFingerprint,
} from "@openmapx/core/navigation";
import type { ProcessorMutation } from "../processor";
import type { SessionEffect } from "../sessionStore";
import type { ReferenceOutcome } from "./GroundReferenceService";

/**
 * What the map knows about the roads of the followed route: traffic lights and
 * landmarks for prompts, speed limits, countries and approach ways. This is
 * when to ask for them, and how an answer is committed.
 */

/** Ask for the next stretch once the driver is this close to its start. */
const PREFETCH_METERS = 5_000;
/** While that stretch is missing, ask again after this much progress. */
const RETRY_METERS = 2_000;

/** How far along the route its roads are known. */
export function coveredMeters({ signalSpans }: GuidedRoute): number {
  return signalSpans?.at(-1)?.to ?? 0;
}

/** The request for a route nothing is known about yet, keyed by its fingerprint. */
export function referenceRequestEffects(session: MobileNavigationSession): SessionEffect[] {
  if (session.kind !== "ground") return [];
  const { startPackage } = session.payload;
  if (startPackage.signalsAlong !== undefined) return [];
  return [{ kind: "request-references", requestId: routeFingerprint(startPackage.route.geometry) }];
}

/**
 * The request for the stretch behind the known one, on a route longer than one
 * answer. The session keeps where it last asked, so a position that drifts back
 * and forth while the driver stands still does not ask again.
 */
export function askForNextReferences(session: GroundMobileSession): {
  session: GroundMobileSession;
  effects: SessionEffect[];
} {
  const nothing = { session, effects: [] };
  const { startPackage, referencesAskedAtMeters: askedAt } = session.payload;
  const covered = coveredMeters(startPackage);
  const along = alongMeters(session);
  if (covered === 0 || along === null || along < covered - PREFETCH_METERS) return nothing;
  if (askedAt !== undefined && along < askedAt + RETRY_METERS) return nothing;
  const { geometry } = startPackage.route;
  if (covered >= (cumulativeDistances(geometry).at(-1) ?? 0)) return nothing;
  return {
    session: { ...session, payload: { ...session.payload, referencesAskedAtMeters: along } },
    effects: [{ kind: "request-references", requestId: routeFingerprint(geometry) }],
  };
}

/** How far along the route the driver was last seen. */
export function alongMeters({ payload }: GroundMobileSession): number | null {
  const along = payload.progress?.alongMeters;
  return typeof along === "number" ? along : null;
}

/** The limits known so far, one per segment of the route, with an answer's added. */
function withSpeedLimits(
  { route, speedLimits }: GuidedRoute,
  { startIndex, byPoint }: { startIndex: number; byPoint: (number | null)[] },
): (number | null)[] {
  const limits = speedLimits
    ? [...speedLimits]
    : new Array<number | null>(route.geometry.length - 1).fill(null);
  // The last point carries the limit of the road before it: the segment it
  // starts belongs to the next answer.
  byPoint.slice(0, -1).forEach((limit, i) => {
    if (limit !== null) limits[startIndex + i] = limit;
  });
  return limits;
}

/**
 * The mutation that adds an answer to what is known about the route, or null
 * when it belongs to another session or route or changes nothing. After a
 * failure prompts stay plain, and the page can say that data is missing.
 */
export function applyGroundReferences(
  session: MobileNavigationSession,
  outcome: ReferenceOutcome,
  nowMs: number,
): ProcessorMutation | null {
  if (session.kind !== "ground" || session.status !== "active") return null;
  if (session.sessionId !== outcome.sessionId) return null;
  const { startPackage, referencesFailed: failedBefore = false } = session.payload;
  const fingerprint = routeFingerprint(startPackage.route.geometry);
  if (fingerprint !== outcome.requestId) return null;
  if (!outcome.ok && (outcome.code === "aborted" || outcome.code === "unsupported")) return null;

  const referencesFailed = !outcome.ok || !outcome.signalSpans;
  const guided = outcome.ok ? withReferences(startPackage, outcome) : startPackage;
  if (guided === startPackage && referencesFailed === failedBefore) return null;
  const { hazardsAsked, ...payload } = session.payload;
  // A camera is held back until the countries on the way to it are known, and
  // where they are not, they are looked up with the next answer about hazards.
  const awaited = startPackage.hazards?.alerts.some(({ type }) => type === "speed_camera");
  return {
    session: {
      ...session,
      revision: session.revision + 1,
      updatedAtMs: nowMs,
      payload: {
        ...payload,
        startPackage: guided,
        referencesFailed,
        ...(hazardsAsked && !awaited && { hazardsAsked }),
      },
    },
    effects: [{ kind: "publish-snapshot", immediate: true }],
  };
}

function withReferences(
  guided: GuidedRoute,
  {
    signalsAlong,
    signalSpans,
    speedLimits,
    countries,
    approachWayIds,
    landmarkReferences,
  }: Extract<ReferenceOutcome, { ok: true }>,
): GuidedRoute {
  // A stretch that is answered twice must not have its lights counted twice.
  const further = signalSpans?.[0] && signalSpans[0].from >= coveredMeters(guided);
  const known = guided.landmarkReferences ?? [];
  const landmarks = (landmarkReferences ?? []).filter(
    ({ stepIndex }) => !known.some((landmark) => landmark.stepIndex === stepIndex),
  );
  return {
    ...guided,
    routeCountries: appendCountrySpans(
      guided.routeCountries ?? [],
      cumulativeDistances(guided.route.geometry),
      countries.startIndex,
      countries.byPoint,
    ),
    ...(speedLimits && { speedLimits: withSpeedLimits(guided, speedLimits) }),
    ...(further && {
      signalsAlong: [...(guided.signalsAlong ?? []), ...(signalsAlong ?? [])],
      signalSpans: [...(guided.signalSpans ?? []), ...signalSpans],
    }),
    ...(approachWayIds && { approachWayIds: { ...guided.approachWayIds, ...approachWayIds } }),
    ...(landmarks.length > 0 && { landmarkReferences: [...known, ...landmarks] }),
  };
}
