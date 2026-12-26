import {
  approachWayIdsFromWindow,
  eligibleLandmarkManeuvers,
  type GroundMobileSession,
  type LandmarkReference,
  type LngLat,
  landmarkManeuverAt,
  maneuverStartMeters,
  positionAt,
  type Route,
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
import { routeLine } from "./routeLine";

/**
 * What the map knows about the roads of the followed route: the traffic lights
 * and landmarks for prompts like "At the second traffic light", the limits of
 * engines that attach none to the route, the countries it passes through and
 * the way each manoeuvre is approached on.
 *
 * Like a reroute it runs outside the coordinator's queue, and its answer
 * re-enters bound to the route it was asked for. It fetches one
 * match window, from the end of what is known or from the driver when that is
 * further, and the landmarks of the eligible manoeuvres inside it, in parallel.
 *
 * The requests carry no credentials: road attributes need no identity.
 */

export interface ReferenceOutcome {
  /** The route it was asked for. */
  routeId: string;
  /** Traffic lights by distance along the route, and the stretch that was matched; absent when it could not be. */
  signalsAlong?: number[];
  signalSpans?: { from: number; to: number }[];
  /** Limits by point of the route's geometry, from `startIndex` on. */
  speedLimits?: { startIndex: number; byPoint: (number | null)[] };
  /** Countries by point, null where none was found: then no later answer names one either. */
  countries?: { startIndex: number; byPoint: (string | null)[] };
  approachWayIds?: Record<number, number>;
  landmarkReferences?: LandmarkReference[];
}

/** The modes whose prompts name landmarks. */
const LANDMARK_MODES: ReadonlySet<string> = new Set(["driving", "motorcycle"]);
/** Below the gateway and Valhalla trace caps. */
const MAX_TRACE_POINTS = 4_500;
const MAX_TRACE_METERS = 100_000;
/** The server's cap on the manoeuvres of one landmark request. */
const MAX_LANDMARK_POINTS = 40;
const REQUEST_TIMEOUT_MS = 30_000;

export class GroundReferenceService {
  private readonly requests = new RemoteRequests(REQUEST_TIMEOUT_MS);

  constructor(private readonly deps: { client: ApiClient }) {}

  abortAll(): void {
    this.requests.abortAll();
  }

  /** Null when it was given up, or nothing of the route is left to ask about. */
  async request(session: GroundMobileSession): Promise<ReferenceOutcome | null> {
    const { startPackage } = session.payload;
    const { routeId } = startPackage;
    const route = startPackage.route as unknown as Route;
    const { geometry } = route;
    const { cumulative: cum } = routeLine(geometry);
    const reached = Math.max(coveredMeters(startPackage), alongMeters(session) ?? 0);
    const startIndex = cum.findLastIndex((along) => along <= reached);
    const startMeters = cum[startIndex];
    if (startMeters === undefined || startIndex >= geometry.length - 1) return null;
    const window = windowGeometry(geometry, startIndex, MAX_TRACE_POINTS, cum, MAX_TRACE_METERS);
    const inWindow = (stepIndex: number) => {
      const along = maneuverStartMeters(route, stepIndex);
      return along >= startMeters && along <= window.endMeters;
    };
    const named = LANDMARK_MODES.has(startPackage.mode)
      ? eligibleLandmarkManeuvers(route)
          .filter(inWindow)
          .flatMap((stepIndex) => landmarkManeuverAt(route, stepIndex) ?? [])
      : [];

    const answer = await this.requests.run((signal) => {
      const options = { client: this.deps.client, signal };
      return Promise.all([
        fetchRouteMatchWindow(window.trace, startPackage.mode, options),
        landmarksOf(named, options),
      ]);
    });
    if (answer === "aborted") return null;
    if (typeof answer === "string") return { routeId };

    const [match, landmarkReferences] = answer;
    const byPoint = window.trace.map((_, i) => match.countriesByPoint[i] ?? null);
    return {
      routeId,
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

/** The landmarks prompts may name at these manoeuvres. */
async function landmarksOf(
  maneuvers: NonNullable<ReturnType<typeof landmarkManeuverAt>>[],
  options: { client: ApiClient; signal: AbortSignal },
): Promise<LandmarkReference[]> {
  const batches = Array.from(
    { length: Math.ceil(maneuvers.length / MAX_LANDMARK_POINTS) },
    (_, i) => maneuvers.slice(i * MAX_LANDMARK_POINTS, (i + 1) * MAX_LANDMARK_POINTS),
  );
  const answers = await Promise.all(
    batches.map(async (batch) => {
      const points = batch.map(({ point: [lon, lat] }) => ({ lat, lon }));
      const results = await fetchNavigationLandmarks(points, options);
      return batch.flatMap((maneuver, i) => {
        const result = results?.[i];
        if (!result || result.unavailable) return [];
        return selectLandmark(maneuver, result.candidates) ?? [];
      });
    }),
  );
  return answers.flat();
}
