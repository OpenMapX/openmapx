import {
  cumulativeDistances,
  type GroundMobileSession,
  type IncidentAlert,
  type LngLat,
  PROGRESS_BUCKET_METERS,
  paddedRouteAheadBounds,
  positionAt,
  progressBucketStartMeters,
  projectEventsToRoute,
  projectRoadAlertsOntoRoute,
  type RoadAlert,
  type RoadHazards,
  type Route,
  routeFingerprint,
} from "@openmapx/core/navigation";
import {
  type ApiClient,
  fetchCountry,
  fetchRoadAlerts,
  fetchRoadConditionsWithStatus,
} from "@openmapx/core/navigation/api";
import { RemoteRequests, type RequestGivenUp } from "../remoteRequests";
import {
  cameraStretch,
  INCIDENT_LOOKAHEAD_METERS,
  knownCountries,
  MAX_ALERT_APPROACH_METERS,
  wantsCameras,
  wantsIncidents,
} from "./groundHazards";

/**
 * Fetches what lies on the road ahead, from outside the coordinator's queue:
 * incidents and closures from the server's road-condition sources, and cameras,
 * crossings and the like from the map. The answer is bound to the session and
 * route it was asked for.
 *
 * Both are asked for in a window that starts where the traveller's 5 km stretch
 * does and always reaches one stretch further than anything is warned of, so
 * the next request has time to answer after the traveller has moved on.
 */

/** What one source answered; `complete` when nothing can be missing from it. */
export interface HazardAnswer<T> {
  items: T[];
  complete: boolean;
}

/** An alert from the map, with the countries looked up for a camera. */
export type MapAlert = RoadAlert & Pick<RoadHazards["alerts"][number], "countries">;

export type HazardOutcome =
  | {
      ok: true;
      /** The fingerprint of the route it was asked for. */
      requestId: string;
      sessionId: string;
      /** Absent when the trip did not want them. */
      incidents?: HazardAnswer<IncidentAlert> & { noSource: boolean };
      alerts: HazardAnswer<MapAlert>;
    }
  | { ok: false; requestId: string; sessionId: string; code: RequestGivenUp | "network" };

export interface HazardRequest {
  requestId: string;
  session: GroundMobileSession;
}

const REQUEST_TIMEOUT_MS = 30_000;
const INCIDENT_WINDOW_METERS = PROGRESS_BUCKET_METERS + INCIDENT_LOOKAHEAD_METERS;
const ALERT_WINDOW_METERS = PROGRESS_BUCKET_METERS + MAX_ALERT_APPROACH_METERS;
/** The server's cap on the area of one alert request, in square degrees. */
const MAX_ALERT_BOX_DEG2 = 0.6;
const MAX_WINDOW_SPLITS = 4;

export class GroundHazardService {
  private readonly client: ApiClient;
  private readonly requests = new RemoteRequests(REQUEST_TIMEOUT_MS);

  constructor(deps: { client: ApiClient }) {
    this.client = deps.client;
  }

  abortAll(): void {
    this.requests.abortAll();
  }

  async request({ requestId, session }: HazardRequest): Promise<HazardOutcome> {
    const base = { requestId, sessionId: session.sessionId };
    const { startPackage, hazardsAsked } = session.payload;
    const route = startPackage.route as unknown as Route;
    // An effect left over from a replaced route asks for nothing.
    if (requestId !== routeFingerprint(route.geometry)) {
      return { ...base, ok: false, code: "aborted" };
    }
    const fromMeters = progressBucketStartMeters(hazardsAsked?.bucket ?? 0);
    const answer = await this.requests.run(async (signal) => {
      const [incidents, alerts] = await Promise.all([
        wantsIncidents(session.payload) ? this.incidents(route, fromMeters, signal) : undefined,
        this.alerts(route.geometry, fromMeters, signal),
      ]);
      const items = await this.withCountries(session, alerts.items, signal);
      return { ...(incidents && { incidents }), alerts: { ...alerts, items } };
    });
    if (typeof answer === "string") return { ...base, ok: false, code: answer };
    if (!answer) return { ...base, ok: false, code: "network" };
    return { ...base, ok: true, ...answer };
  }

  /** A route across the date line has two boxes; both must answer for the absence of anything to count. */
  private async incidents(route: Route, fromMeters: number, signal: AbortSignal) {
    const boxes = paddedRouteAheadBounds(route.geometry, fromMeters, INCIDENT_WINDOW_METERS) ?? [];
    const answers = await Promise.all(
      boxes.map(({ west, south, east, north }) =>
        fetchRoadConditionsWithStatus([west, south, east, north], { client: this.client, signal }),
      ),
    );
    return {
      items: projectEventsToRoute(
        answers.flatMap(({ ok, events }) => (ok ? events : [])),
        route.geometry,
        0,
        { routeSteps: route.steps, lookaheadMeters: Number.POSITIVE_INFINITY },
      ),
      complete: answers.every(({ ok, partial, truncated }) => ok && !partial && !truncated),
      noSource: answers.length > 0 && answers.every(({ noSource }) => noSource),
    };
  }

  private async alerts(
    geometry: LngLat[],
    fromMeters: number,
    signal: AbortSignal,
  ): Promise<HazardAnswer<RoadAlert>> {
    const answers = await Promise.all(
      alertBoxes(geometry, fromMeters, ALERT_WINDOW_METERS).map((box) =>
        fetchRoadAlerts(box, { client: this.client, signal }),
      ),
    );
    // Neighbouring boxes overlap, so an alert can come from both.
    const found = new Map(answers.flatMap((alerts) => alerts ?? []).map((raw) => [raw.id, raw]));
    return {
      items: projectRoadAlertsOntoRoute(
        [...found.values()],
        geometry,
        cumulativeDistances(geometry),
        { fromMeters, toMeters: fromMeters + ALERT_WINDOW_METERS },
      ),
      complete: answers.every((alerts) => alerts !== null),
    };
  }

  /**
   * Looks up the country at both ends of the way to a camera, where the route's
   * own countries have a gap there. A country already looked up is kept.
   */
  private async withCountries(
    session: GroundMobileSession,
    alerts: RoadAlert[],
    signal: AbortSignal,
  ): Promise<MapAlert[]> {
    if (!wantsCameras(session.payload)) return alerts;
    const { route, routeCountries, hazards } = session.payload.startPackage;
    const geometry = route.geometry as LngLat[];
    const cum = cumulativeDistances(geometry);
    const countryAt = (point: LngLat) =>
      fetchCountry(point, this.client, { signal }).catch(() => null);
    return Promise.all(
      alerts.map(async (alert) => {
        if (alert.type !== "speed_camera") return alert;
        const stretch = cameraStretch(alert, cum.at(-1) ?? 0);
        if (!knownCountries(routeCountries, stretch)?.includes(null)) return alert;
        const before = hazards?.alerts.find(({ id }) => id === alert.id)?.countries;
        if (before && !before.includes(null)) return { ...alert, countries: before };
        const approach = positionAt(geometry, cum, stretch.approachMeters).point;
        return {
          ...alert,
          countries: await Promise.all([countryAt(approach), countryAt(alert.coord)]),
        };
      }),
    );
  }
}

/** The boxes along a stretch, halved until none is larger than the server answers for. */
function alertBoxes(
  geometry: LngLat[],
  fromMeters: number,
  lengthMeters: number,
  splits = 0,
): NonNullable<ReturnType<typeof paddedRouteAheadBounds>> {
  const boxes = paddedRouteAheadBounds(geometry, fromMeters, lengthMeters) ?? [];
  const tooLarge = boxes.some(
    ({ north, south, east, west }) =>
      Math.abs((north - south) * (east - west)) > MAX_ALERT_BOX_DEG2,
  );
  if (!tooLarge || splits === MAX_WINDOW_SPLITS) return boxes;
  const half = lengthMeters / 2;
  return [
    ...alertBoxes(geometry, fromMeters, half, splits + 1),
    ...alertBoxes(geometry, fromMeters + half, half, splits + 1),
  ];
}
