import {
  approachWayIdsFromWindow,
  cumulativeDistances,
  eligibleLandmarkManeuvers,
  type GroundMobileSession,
  type LandmarkReference,
  type LngLat,
  landmarkManeuverAt,
  maneuverStartMeters,
  positionAt,
  type Route,
  routeFingerprint,
  selectLandmark,
  signalAlongDistances,
  windowGeometry,
} from "@openmapx/core/navigation";
import {
  type ApiClient,
  fetchNavigationLandmarks,
  fetchRouteMatchWindow,
} from "@openmapx/core/navigation/api";
import { RemoteRequests } from "../remoteRequests";
import { alongMeters, coveredMeters } from "./groundReferences";

/**
 * What the map knows about the roads of the followed route: the traffic lights
 * and landmarks for prompts like "At the second traffic light", the limits of
 * engines that attach none to the route, the countries it passes through and
 * the way each manoeuvre is approached on.
 *
 * Like a reroute it runs outside the coordinator's queue, and its answer
 * re-enters bound to the session and route it was asked for. It fetches one
 * match window, from the end of what is known or from the driver when that is
 * further, and the landmarks of the eligible manoeuvres inside it, in parallel.
 *
 * The requests carry no credentials: road attributes need no identity.
 */

export type ReferenceFailureCode = "aborted" | "timeout" | "network" | "unsupported";

export type ReferenceOutcome =
  | {
      ok: true;
      /** The fingerprint of the route it was asked for. */
      requestId: string;
      sessionId: string;
      /** Traffic lights by distance along the route, and the stretch that was matched; absent when it could not be. */
      signalsAlong?: number[];
      signalSpans?: { from: number; to: number }[];
      /** Limits by point of the route's geometry, from `startIndex` on. */
      speedLimits?: { startIndex: number; byPoint: (number | null)[] };
      /** Countries by point, null where none was found: then no later answer names one either. */
      countries: { startIndex: number; byPoint: (string | null)[] };
      approachWayIds?: Record<number, number>;
      landmarkReferences?: LandmarkReference[];
    }
  | { ok: false; requestId: string; sessionId: string; code: ReferenceFailureCode };

export interface ReferenceRequest {
  requestId: string;
  session: GroundMobileSession;
}

export interface ReferenceServiceDeps {
  client: ApiClient;
}

/** The modes whose prompts name landmarks. */
const LANDMARK_MODES: ReadonlySet<string> = new Set(["driving", "motorcycle"]);
/** Below the gateway and Valhalla trace caps. */
const MAX_TRACE_POINTS = 4_500;
const MAX_TRACE_METERS = 100_000;
const MAX_LANDMARK_POINTS = 40;
const REQUEST_TIMEOUT_MS = 30_000;

export class GroundReferenceService {
  private readonly client: ApiClient;
  private readonly requests = new RemoteRequests(REQUEST_TIMEOUT_MS);

  constructor(deps: ReferenceServiceDeps) {
    // References are optional: a refused protocol leaves plain prompts, and the
    // reroute and refresh paths report the update.
    this.client = deps.client;
  }

  abortAll(): void {
    this.requests.abortAll();
  }

  async request({ requestId, session }: ReferenceRequest): Promise<ReferenceOutcome> {
    const base = { requestId, sessionId: session.sessionId };
    const { startPackage } = session.payload;
    const route = startPackage.route as unknown as Route;
    const { geometry } = route;
    const cum = cumulativeDistances(geometry);
    const reached = Math.max(coveredMeters(startPackage), alongMeters(session) ?? 0);
    const startIndex = cum.findLastIndex((along) => along <= reached);
    const startMeters = cum[startIndex];
    if (
      requestId !== routeFingerprint(geometry) ||
      startMeters === undefined ||
      startIndex >= geometry.length - 1
    ) {
      return { ...base, ok: false, code: "unsupported" };
    }
    const window = windowGeometry(geometry, startIndex, MAX_TRACE_POINTS, cum, MAX_TRACE_METERS);
    const inWindow = (stepIndex: number) => {
      const along = maneuverStartMeters(route, stepIndex);
      return along >= startMeters && along <= window.endMeters;
    };
    const named = LANDMARK_MODES.has(startPackage.mode)
      ? eligibleLandmarkManeuvers(route)
          .filter(inWindow)
          .slice(0, MAX_LANDMARK_POINTS)
          .flatMap((stepIndex) => landmarkManeuverAt(route, stepIndex) ?? [])
      : [];

    const answer = await this.requests.run((signal) => {
      const options = { client: this.client, signal };
      return Promise.all([
        fetchRouteMatchWindow(window.trace, startPackage.mode, options),
        named.length > 0
          ? fetchNavigationLandmarks(
              named.map(({ point }) => ({ lat: point[1], lon: point[0] })),
              options,
            )
          : Promise.resolve([]),
      ]);
    });
    if (typeof answer === "string") return { ...base, ok: false, code: answer };
    if (!answer) return { ...base, ok: false, code: "network" };

    const [match, landmarks] = answer;
    const landmarkReferences = (landmarks ?? []).flatMap((result, i) => {
      const maneuver = named[i];
      if (!maneuver || result.unavailable) return [];
      return selectLandmark(maneuver, result.candidates) ?? [];
    });
    const byPoint = window.trace.map((_, i) => match.countriesByPoint[i] ?? null);
    return {
      ...base,
      ok: true,
      countries: { startIndex, byPoint },
      ...(landmarkReferences.length > 0 && { landmarkReferences }),
      ...(!match.failed && {
        signalsAlong: signalAlongDistances(
          match.signals,
          geometry,
          cum,
          startIndex,
          startIndex + window.trace.length - 1,
        ),
        signalSpans: [{ from: startMeters, to: window.endMeters }],
        approachWayIds: approachWayIdsFromWindow(
          route.steps.flatMap((_, stepIndex): { stepIndex: number; point: LngLat }[] =>
            stepIndex > 0 && inWindow(stepIndex)
              ? [
                  {
                    stepIndex,
                    point: positionAt(geometry, cum, maneuverStartMeters(route, stepIndex)).point,
                  },
                ]
              : [],
          ),
          match,
        ),
      }),
      ...(match.speedLimitsByPoint.some((limit) => limit !== null) && {
        speedLimits: { startIndex, byPoint: match.speedLimitsByPoint },
      }),
    };
  }
}
