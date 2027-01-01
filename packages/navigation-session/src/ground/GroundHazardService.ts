import {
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
} from "@openmapx/core/navigation";
import {
  type ApiClient,
  fetchCountry,
  fetchRoadAlerts,
  fetchRoadConditionsWithStatus,
  serverNow,
} from "@openmapx/core/navigation/api";
import { RemoteRequests } from "../remoteRequests";
import {
  cameraStretch,
  INCIDENT_LOOKAHEAD_METERS,
  MAX_ALERT_APPROACH_METERS,
  needsCountries,
  wantsIncidents,
} from "./groundHazards";
import { routeLine } from "./routeLine";

/**
 * Fetches what lies on the road ahead, from outside the coordinator's queue:
 * incidents and closures from the server's road-condition sources, and cameras,
 * crossings and the like from the map. The answer is bound to the route it was
 * asked for.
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

export interface HazardOutcome {
  /** The route it was asked for. */
  routeId: string;
  /** Absent when the trip did not want them. */
  incidents?: HazardAnswer<IncidentAlert> & { noSource: boolean };
  alerts: HazardAnswer<MapAlert>;
}

const REQUEST_TIMEOUT_MS = 30_000;
/** The answer about the road ahead does not wait longer for the country of a camera. */
const COUNTRY_TIMEOUT_MS = 5_000;
const NOTHING_KNOWN = { items: [], complete: false };
const INCIDENT_WINDOW_METERS = PROGRESS_BUCKET_METERS + INCIDENT_LOOKAHEAD_METERS;
const ALERT_WINDOW_METERS = PROGRESS_BUCKET_METERS + MAX_ALERT_APPROACH_METERS;
/** The server's cap on the area of one alert request, in square degrees. */
const MAX_ALERT_BOX_DEG2 = 0.6;
const MAX_WINDOW_SPLITS = 4;

export class GroundHazardService {
  private readonly requests = new RemoteRequests(REQUEST_TIMEOUT_MS);

  constructor(private readonly deps: { client: ApiClient }) {}

  abortAll(): void {
    this.requests.abortAll();
  }

  /** Null when it was given up. A source that failed has an answer that is not complete. */
  async request(session: GroundMobileSession): Promise<HazardOutcome | null> {
    const { startPackage, hazardsAsked } = session.payload;
    const { routeId } = startPackage;
    const route = startPackage.route as unknown as Route;
    const { mode } = startPackage;
    const wanted = wantsIncidents(session.payload);
    const fromMeters = progressBucketStartMeters(hazardsAsked?.bucket ?? 0);
    const answer = await this.requests.run(async (signal) => {
      const [incidents, alerts] = await Promise.all([
        wanted ? this.incidents(route, mode, fromMeters, signal) : undefined,
        this.alerts(route.geometry, fromMeters, signal),
      ]);
      const items = await this.withCountries(session, alerts.items, signal);
      return { ...(incidents && { incidents }), alerts: { ...alerts, items } };
    });
    if (answer === "aborted") return null;
    if (typeof answer !== "string") return { routeId, ...answer };
    return {
      routeId,
      ...(wanted && { incidents: { ...NOTHING_KNOWN, noSource: false } }),
      alerts: NOTHING_KNOWN,
    };
  }

  /** A route across the date line has two boxes; both must answer for the absence of anything to count. */
  private async incidents(
    route: Route,
    mode: GroundMobileSession["payload"]["startPackage"]["mode"],
    fromMeters: number,
    signal: AbortSignal,
  ) {
    const boxes = paddedRouteAheadBounds(route.geometry, fromMeters, INCIDENT_WINDOW_METERS) ?? [];
    const answers = await Promise.all(
      boxes.map(({ west, south, east, north }) =>
        fetchRoadConditionsWithStatus([west, south, east, north], {
          // Every one of them may be spoken, shown as an alert or routed around.
          use: "alerts",
          client: this.deps.client,
          signal,
        }),
      ),
    );
    // A deadline is on the server's clock. The trip, which keeps it without asking
    // again, only has this device's.
    const clockMs = serverNow();
    const aheadMs = clockMs - Date.now();
    const items = projectEventsToRoute(
      answers.flatMap(({ ok, events }) => (ok ? events : [])),
      route.geometry,
      0,
      {
        routeSteps: route.steps,
        lookaheadMeters: Number.POSITIVE_INFINITY,
        clock: new Date(clockMs),
        mode,
      },
    );
    return {
      items: items.map((item) =>
        item.expiresAtMs === undefined
          ? item
          : { ...item, expiresAtMs: item.expiresAtMs - aheadMs },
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
        fetchRoadAlerts(box, { client: this.deps.client, signal }),
      ),
    );
    // Neighbouring boxes overlap, so an alert can come from both.
    const found = new Map(answers.flatMap((alerts) => alerts ?? []).map((raw) => [raw.id, raw]));
    return {
      items: projectRoadAlertsOntoRoute(
        [...found.values()],
        geometry,
        routeLine(geometry).cumulative,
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
    const { route, hazards } = session.payload.startPackage;
    const geometry = route.geometry as LngLat[];
    const { cumulative: cum } = routeLine(geometry);
    const countryAt = (point: LngLat) =>
      fetchCountry(point, this.deps.client, { signal, timeoutMs: COUNTRY_TIMEOUT_MS }).catch(
        () => null,
      );
    return Promise.all(
      alerts.map(async (alert) => {
        if (!needsCountries(alert, session.payload)) return alert;
        const before = hazards?.alerts.find(({ id }) => id === alert.id)?.countries;
        if (before?.length === 2 && !before.includes(null)) return { ...alert, countries: before };
        const { approachMeters } = cameraStretch(alert, session.payload);
        const approach = positionAt(geometry, cum, approachMeters).point;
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
