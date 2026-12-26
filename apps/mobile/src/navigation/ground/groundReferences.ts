import {
  cumulativeDistances,
  type GroundMobileSession,
  type GroundNavigationStartPackage,
  type MobileNavigationSession,
  routeFingerprint,
} from "@openmapx/core/navigation";
import type { SessionEffect } from "../../storage/SessionRepository";
import type { ProcessorMutation } from "../processor";
import type { ReferenceOutcome } from "./GroundReferenceService";
import { validateGroundStartPackage } from "./groundSession";

/**
 * Voice references and speed limits for the route a native ground session
 * follows: when to ask for them, and how an answer is committed.
 */

const REFERENCE_MODES: ReadonlySet<string> = new Set(["driving", "motorcycle"]);
/** Ask for the next stretch once the driver is this close to its start. */
const PREFETCH_METERS = 5_000;
/** While that stretch is missing, ask again after this much progress. */
const RETRY_METERS = 2_000;
/** Signals this far behind the driver stay, so that a junction being passed is not cut in two. */
const KEPT_BEHIND_METERS = 1_000;
/** The start package's bounds. A longer signal list is left out: half of one would make counts wrong. */
const MAX_SIGNALS = 2_000;
const MAX_LANDMARKS = 400;

/** How far along the route the package's traffic signals are known. */
export function coveredMeters({ signalSpans }: GroundNavigationStartPackage): number {
  return signalSpans?.at(-1)?.to ?? 0;
}

/**
 * The request for a driving session whose start package carries no traffic
 * signals (landmarks from the page may already be there), keyed by the route's
 * fingerprint; nothing otherwise.
 */
export function referenceRequestEffects(session: MobileNavigationSession): SessionEffect[] {
  if (session.kind !== "ground") return [];
  const { startPackage } = session.payload;
  if (!REFERENCE_MODES.has(startPackage.mode)) return [];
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
  if (!REFERENCE_MODES.has(startPackage.mode)) return nothing;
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

/** The package's limits, one per segment of the route, with an answer's added. */
function withSpeedLimits(
  { route, capturedLiveSpeedLimits }: GroundNavigationStartPackage,
  { startIndex, byPoint }: { startIndex: number; byPoint: (number | null)[] },
): (number | null)[] {
  const limits = capturedLiveSpeedLimits
    ? [...capturedLiveSpeedLimits]
    : new Array<number | null>(route.geometry.length - 1).fill(null);
  // The last point carries the limit of the road before it: the segment it
  // starts belongs to the next answer.
  byPoint.slice(0, -1).forEach((limit, i) => {
    if (limit !== null) limits[startIndex + i] = limit;
  });
  return limits;
}

/**
 * The package's signals with a later stretch added. What lies behind the
 * driver makes room, so a long route does not run out of the package's bounds.
 */
function withSignals(
  session: GroundMobileSession,
  signalsAlong: number[] | undefined,
  signalSpans: { from: number; to: number }[] | undefined,
): Pick<GroundNavigationStartPackage, "signalsAlong" | "signalSpans"> {
  const { startPackage } = session.payload;
  if (!signalsAlong || !signalSpans?.[0]) return {};
  if (signalSpans[0].from < coveredMeters(startPackage)) return {};
  const keptFrom = (alongMeters(session) ?? 0) - KEPT_BEHIND_METERS;
  const signals = [
    ...(startPackage.signalsAlong ?? []).filter((along) => along >= keptFrom),
    ...signalsAlong,
  ];
  if (signals.length > MAX_SIGNALS) return {};
  return {
    signalsAlong: signals,
    signalSpans: [
      ...(startPackage.signalSpans ?? []).filter(({ to }) => to >= keptFrom),
      ...signalSpans,
    ],
  };
}

/**
 * The mutation that writes an answer into the start package, or null when it
 * is a failure, belongs to another session or route, adds nothing, or does not
 * fit the package's bounds. Prompts stay plain in every null case. Only what the
 * package lacks is filled: evidence the page handed over is kept until the
 * driver has passed it.
 */
export function applyGroundReferences(
  session: MobileNavigationSession,
  outcome: ReferenceOutcome,
  nowMs: number,
): ProcessorMutation | null {
  if (!outcome.ok || session.kind !== "ground" || session.status !== "active") return null;
  if (session.sessionId !== outcome.sessionId) return null;
  const { startPackage } = session.payload;
  if (routeFingerprint(startPackage.route.geometry) !== outcome.routeFingerprint) return null;

  const { signalsAlong, signalSpans, speedLimits } = outcome;
  const known = startPackage.landmarkReferences ?? [];
  const landmarks = (outcome.landmarkReferences ?? []).filter(
    ({ stepIndex }) => !known.some((landmark) => landmark.stepIndex === stepIndex),
  );
  const added = {
    ...(speedLimits && { capturedLiveSpeedLimits: withSpeedLimits(startPackage, speedLimits) }),
    ...withSignals(session, signalsAlong, signalSpans),
    ...(landmarks.length > 0 && {
      landmarkReferences: [...known, ...landmarks].slice(-MAX_LANDMARKS),
    }),
  };
  if (Object.keys(added).length === 0) return null;
  const validated = validateGroundStartPackage({ ...startPackage, ...added });
  if (!validated.ok) return null;
  return {
    session: {
      ...session,
      revision: session.revision + 1,
      updatedAtMs: nowMs,
      payload: { ...session.payload, startPackage: validated.startPackage },
    },
    effects: [],
  };
}
