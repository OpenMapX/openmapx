import {
  angularDifference,
  bearingBetween,
  type DirectedExclusion,
  haversineDistance,
  itemAt,
  type LngLat,
  type RoadConditionRouteImpact,
  type Route,
  type RoutingOptions,
} from "@openmapx/core";
import {
  dataManagerOperations,
  type PlannedTrafficClosures,
} from "@openmapx/core/data-manager-contracts";
import {
  getGetPlannedTrafficClosuresUrl,
  validateDataManagerBaseUrl,
} from "@openmapx/core/data-manager-sdk";
import { envString } from "@openmapx/core/server-env";
import { readDataManagerToken } from "@openmapx/core/service-secret-files";
import type { IntegrationContext } from "@openmapx/integration-framework";
import { clearOfEndpoints } from "./local-access.js";

/**
 * Closures for a trip at a later instant. The live-traffic write closes
 * edges only for a depart-now trip, so a planned trip excludes the bound
 * closures in force at its travel instant per request: each as points on the
 * closed carriageway with the direction closed there, which the engine
 * applies to that direction alone. Only closures the returned route actually
 * travels are excluded, then the route is planned again, so a long trip
 * spends its exclusion budget on the closures in its way. Every route is
 * checked for the times and roads of its own: a detour changes both.
 */

type PlannedClosure = PlannedTrafficClosures["closures"][number];
type Sample = PlannedClosure["samples"][number];
type Box = [number, number, number, number];

/** A route vertex this near a sample, heading within `ON_ROUTE_HEADING_DEG` of it, travels the closure. */
const ON_ROUTE_DISTANCE_M = 12;
const ON_ROUTE_HEADING_DEG = 45;
/** A route is planned again at most this often; one still on a closure then says so. */
export const MAX_ROUTE_CLOSURE_PLANS = 3;
/** And a trip with several parts at most this often. */
export const MAX_TRIP_CLOSURE_PLANS = 6;
/** One read of the closures may take this long. */
const CLOSURE_READ_TIMEOUT_MS = 2_000;
/** All reads and further plans of one trip take this long together; none starts after that. */
const TRIP_CLOSURE_MS = 10_000;
/**
 * Directed points one request may carry: the engine accepts 50 exclusion
 * points in all, and these must never be dropped, so a margin stays for the
 * undirected points of feeds without graph evidence.
 */
export const MAX_DIRECTED_EXCLUSIONS = 40;
/**
 * A sample this near a waypoint is never excluded: the engine excludes the
 * whole edge under a point, and the waypoint's own edge excluded leaves a leg
 * without a start or end.
 */
const END_CLEARANCE_M = 150;
/** The box asked about grows by this much around the routes, in degrees. */
const BOX_MARGIN_DEG = 0.02;

/** A route, or one leg of it. */
type Path = Pick<Route, "geometry">;

/** The paths driven from, or reached at, one instant. Closures are checked for that moment, not for the whole drive. */
export interface TravelledPart {
  paths: readonly Path[];
  at: Date;
}

/** What one trip has read about closures, and what it may still spend on them. */
export interface TripClosures {
  /** Further plans. */
  plans: number;
  /** Time for further reads and plans. */
  budgetMs: number;
  /** The closures did not answer: the rest of the trip does not wait for them. */
  outage: boolean;
  answers: { box: Box; at: number; planned: PlannedTrafficClosures }[];
}

export const tripClosures = (plans = MAX_TRIP_CLOSURE_PLANS): TripClosures => ({
  plans,
  budgetMs: TRIP_CLOSURE_MS,
  outage: false,
  answers: [],
});

/** The bound closures in force around a part of the trip, or null when they are unknown. */
async function readPlannedClosures(
  ctx: IntegrationContext,
  trip: TripClosures,
  { paths, at }: TravelledPart,
): Promise<PlannedTrafficClosures | null> {
  const box = routesBox(paths);
  // A detour well inside an area already asked about needs no new question.
  const near = routesBox(paths, BOX_MARGIN_DEG / 2);
  if (!box || !near) return null;
  const known = trip.answers.find(
    (answer) =>
      answer.at === at.getTime() &&
      answer.box[0] <= near[0] &&
      answer.box[1] <= near[1] &&
      answer.box[2] >= near[2] &&
      answer.box[3] >= near[3] &&
      Date.parse(answer.planned.validUntil) > Date.now(),
  );
  if (known) return known.planned;
  const operation = dataManagerOperations.getPlannedTrafficClosures;
  const [west, south, east, north] = box;
  const query = { west, south, east, north, at: at.toISOString() };
  // A part too wide for one question stays unchecked. That is no outage.
  if (!operation.request.query.safeParse(query).success) return null;
  if (trip.outage || trip.budgetMs <= 0) return null;
  try {
    const token = readDataManagerToken();
    if (!token) throw new Error("No data manager token");
    const base = validateDataManagerBaseUrl(
      ctx.getRequiredService("data-manager")?.url ??
        envString("DATA_MANAGER_URL", "http://localhost:4000"),
    );
    const response = await ctx.http.get<unknown>(
      `${base}${getGetPlannedTrafficClosuresUrl(query)}`,
      {
        timeoutMs: Math.min(CLOSURE_READ_TIMEOUT_MS, Math.ceil(trip.budgetMs)),
        maxResponseBytes: 4 * 1024 * 1024,
        cache: { ttl: 0 },
        headers: { Authorization: `Bearer ${token}`, "Cache-Control": "no-cache" },
      },
    );
    const planned = operation.responses[200].schema.parse(response);
    trip.answers.push({ box, at: at.getTime(), planned });
    return planned;
  } catch (err) {
    ctx.log.warn("[routing] planned closures unavailable", err as Error);
    trip.outage = true;
    return null;
  }
}

/** The box around every route's geometry, grown by `margin` degrees; null without geometry. */
export function routesBox(routes: readonly Path[], margin = BOX_MARGIN_DEG): Box | null {
  const box: Box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const route of routes) {
    for (const [lon, lat] of route.geometry) {
      box[0] = Math.min(box[0], lon - margin);
      box[1] = Math.min(box[1], lat - margin);
      box[2] = Math.max(box[2], lon + margin);
      box[3] = Math.max(box[3], lat + margin);
    }
  }
  return Number.isFinite(box[0]) ? box : null;
}

/** Route segments bucketed by a coarse grid, so each sample tests only the segments near it. */
const CELL_DEG = 0.005;
function segmentIndex(geometry: readonly LngLat[]): Map<string, number[]> {
  const cells = new Map<string, number[]>();
  for (let i = 0; i + 1 < geometry.length; i++) {
    const a = itemAt(geometry, i, "route vertex");
    const b = itemAt(geometry, i + 1, "route vertex");
    const x0 = Math.floor(Math.min(a[0], b[0]) / CELL_DEG);
    const x1 = Math.floor(Math.max(a[0], b[0]) / CELL_DEG);
    const y0 = Math.floor(Math.min(a[1], b[1]) / CELL_DEG);
    const y1 = Math.floor(Math.max(a[1], b[1]) / CELL_DEG);
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        const key = `${x}:${y}`;
        const list = cells.get(key);
        if (list) list.push(i);
        else cells.set(key, [i]);
      }
    }
  }
  return cells;
}

/** Distance in metres from `p` to the segment from `a` to `b`, on a local flat projection. */
function distanceToSegment(p: LngLat, a: LngLat, b: LngLat): number {
  const k = Math.cos((p[1] * Math.PI) / 180);
  const dx = (b[0] - a[0]) * k;
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t =
    len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * k * dx + (p[1] - a[1]) * dy) / len2));
  return haversineDistance(p, [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
}

/** Whether a route of `geometry`, indexed by `cells`, passes `sample` in the direction it closes. */
function travels(
  geometry: readonly LngLat[],
  cells: Map<string, number[]>,
  sample: Sample,
): boolean {
  const p: LngLat = [sample.lon, sample.lat];
  const cx = Math.floor(sample.lon / CELL_DEG);
  const cy = Math.floor(sample.lat / CELL_DEG);
  for (let x = cx - 1; x <= cx + 1; x++) {
    for (let y = cy - 1; y <= cy + 1; y++) {
      for (const i of cells.get(`${x}:${y}`) ?? []) {
        // The index holds only segments that start below the last vertex.
        const a = itemAt(geometry, i, "route vertex");
        const b = itemAt(geometry, i + 1, "route vertex");
        if (a[0] === b[0] && a[1] === b[1]) continue;
        if (distanceToSegment(p, a, b) > ON_ROUTE_DISTANCE_M) continue;
        if (angularDifference(bearingBetween(a, b), sample.heading) <= ON_ROUTE_HEADING_DEG)
          return true;
      }
    }
  }
  return false;
}

/**
 * The closures each route travels in their closed direction, with the
 * samples it passed: those are where an exclusion would stop it.
 */
export function closuresOnRoutes(
  routes: readonly Path[],
  closures: readonly PlannedClosure[],
): Map<string, Sample[]> {
  const hits = new Map<string, Sample[]>();
  if (closures.length === 0) return hits;
  for (const route of routes) {
    const cells = segmentIndex(route.geometry);
    for (const closure of closures) {
      const passed = closure.samples.filter((s) => travels(route.geometry, cells, s));
      if (passed.length === 0) continue;
      const known = hits.get(closure.id) ?? [];
      for (const s of passed) if (!known.includes(s)) known.push(s);
      hits.set(closure.id, known);
    }
  }
  return hits;
}

/**
 * Whether a closure may be excluded for this trip. A road open to local
 * access stays open where an end of the trip lies on it: excluding it would
 * cut the trip's own start or destination off. A stop on it is no such end.
 */
function excludable(closure: PlannedClosure, waypoints: readonly LngLat[]): boolean {
  if (!closure.localAccess) return true;
  return clearOfEndpoints(
    closure.samples.map((s) => [s.lon, s.lat] as LngLat),
    waypoints,
  );
}

/** An exclusion's place and direction: the way back passes the same points the other way. */
const exclusionKey = ({ point: [lon, lat], heading }: DirectedExclusion) =>
  `${lon},${lat},${heading}`;

const earliest = (instants: (string | null)[]): string | null =>
  instants.filter((instant) => instant !== null).sort((a, b) => Date.parse(a) - Date.parse(b))[0] ??
  null;

/** What the check of a route's planned closures came to. */
export interface PlannedClosureOutcome {
  /** Shadow evidence is logged, never excluded. */
  shadow: boolean;
  /** Closures an earlier route travelled and this one does not, as far as it was checked. */
  avoided: number;
  /** Closures the route still travels. */
  onRoute: number;
  /** Closures in force without a place on the road network. */
  unrepresentable: number;
  /** Whether the closures around every part of the route were known. */
  complete: boolean;
  /** When the evidence lapses; null without any. */
  validUntil: string | null;
}

/**
 * The route impact once planned closures have been weighed, by one outcome for
 * each route the trip was planned in: a trip still travelling a closure is
 * `limited`; a check that failed for a part of the trip, or whose evidence has
 * lapsed, says so; otherwise the reasons record that the closures in force then
 * were routed around.
 */
export function plannedClosureImpact(
  impact: RoadConditionRouteImpact | undefined,
  ...outcomes: PlannedClosureOutcome[]
): RoadConditionRouteImpact {
  const base: RoadConditionRouteImpact = impact ?? {
    availability: "unsupported",
    evaluatedAt: new Date().toISOString(),
    validUntil: null,
    reasons: [],
  };
  const reasons = new Set(base.reasons);
  let { availability, validUntil } = base;
  const lapses = earliest(outcomes.map((outcome) => outcome.validUntil));
  const until = lapses === null ? Infinity : Date.parse(lapses);
  const checked = outcomes.every(({ complete }) => complete) && until > Date.now();
  if (!checked) reasons.add("planned_closures_unavailable");
  // A claim to be current holds no longer than the evidence behind it.
  if (availability === "current" && validUntil && until < Date.parse(validUntil))
    validUntil = lapses;
  for (const { shadow, avoided, unrepresentable, onRoute } of outcomes) {
    if (shadow) {
      if (onRoute > 0) reasons.add("planned_closures_shadow");
      continue;
    }
    if (avoided > 0 && checked) reasons.add("planned_closures_avoided");
    if (unrepresentable > 0) reasons.add("planned_closures_unrepresentable");
    if (onRoute > 0) {
      reasons.add("planned_closure_on_route");
      availability = "limited";
    }
  }
  return { ...base, availability, validUntil, reasons: [...reasons] };
}

export interface PlannedClosureInput<T extends { routes: Route[] }> {
  first: T;
  /** The waypoints of the route itself. */
  waypoints: readonly LngLat[];
  /** Those of the whole trip, where the route is one leg of it. */
  tripWaypoints?: readonly LngLat[];
  /**
   * When each part of a result starts or is reached; null where it does not
   * say. A part that starts now is left out: live traffic keeps it off closed
   * roads.
   */
  parts: (result: T) => TravelledPart[] | null;
  options: RoutingOptions;
  plan: (options: RoutingOptions) => Promise<T>;
  /** Further plans left to a later route of the same trip. */
  keepPlans?: number;
}

/**
 * Checks the route of `first` for the closures in force at the moment each
 * part starts or is reached and plans again around all it met so far, until a
 * route meets none or the trip's plans or time are spent. The samples a route
 * passed become directed exclusions; a closure entered past an excluded point
 * is met again and excluded there too. Stops at the directed-exclusion budget
 * rather than dropping points. Where the exclusions leave no path, the route
 * before them stays. Shadow evidence is evaluated and logged but never
 * excluded. Returns the result to answer with and what its own check came to.
 */
export async function avoidPlannedClosures<T extends { routes: Route[] }>(
  ctx: IntegrationContext,
  input: PlannedClosureInput<T>,
  trip: TripClosures = tripClosures(MAX_ROUTE_CLOSURE_PLANS),
): Promise<{ result: T; outcome: PlannedClosureOutcome }> {
  const directed: DirectedExclusion[] = [...(input.options.directedExclusions ?? [])];
  const collected = new Set(directed.map(exclusionKey));
  const excluded = new Set<string>();

  const spend = async <R>(work: () => Promise<R>): Promise<R> => {
    const startedAt = performance.now();
    try {
      return await work();
    } finally {
      trip.budgetMs -= performance.now() - startedAt;
    }
  };

  const planAgain = async (added: DirectedExclusion[]) => {
    if (added.length === 0 || directed.length + added.length > MAX_DIRECTED_EXCLUSIONS) return null;
    if (trip.plans <= (input.keepPlans ?? 0) || trip.budgetMs <= 0) return null;
    trip.plans--;
    directed.push(...added);
    try {
      const options = { ...input.options, directedExclusions: [...directed] };
      const result = await spend(() => input.plan(options));
      const parts = result.routes.length > 0 ? input.parts(result) : null;
      return parts && { result, parts };
    } catch {
      return null;
    }
  };

  let route = { result: input.first, parts: input.parts(input.first) };
  for (;;) {
    const parts = route.parts ?? [];
    const answers = await spend(() =>
      Promise.all(parts.map((part) => readPlannedClosures(ctx, trip, part))),
    );

    const known = answers.filter((answer) => answer !== null);
    const shadow = known.some(({ mode }) => mode !== "active");
    const onRoute = new Set<string>();
    const added: DirectedExclusion[] = [];
    for (const [index, { paths }] of parts.entries()) {
      const closures = answers[index]?.closures ?? [];
      const travelled = closuresOnRoutes(paths, closures);
      for (const closure of closures) {
        // A local-access road an end lies on is the trip's own way in or out.
        if (
          !travelled.has(closure.id) ||
          !excludable(closure, input.tripWaypoints ?? input.waypoints)
        )
          continue;
        onRoute.add(closure.id);
        for (const { lon, lat, heading } of travelled.get(closure.id) ?? []) {
          // One point past the budget already rules out another plan.
          if (directed.length + added.length > MAX_DIRECTED_EXCLUSIONS) break;
          const exclusion: DirectedExclusion = { point: [lon, lat], heading };
          const key = exclusionKey(exclusion);
          if (collected.has(key)) continue;
          if (input.waypoints.some((w) => haversineDistance(w, exclusion.point) < END_CLEARANCE_M))
            continue;
          collected.add(key);
          added.push(exclusion);
        }
      }
    }
    if (shadow && onRoute.size > 0)
      ctx.log.info(
        `[routing] shadow: ${onRoute.size} planned closure(s) on the route, not excluded`,
      );

    const next = shadow ? null : await planAgain(added);
    if (!next) {
      return {
        result: route.result,
        outcome: {
          shadow,
          avoided: [...excluded].filter((id) => !onRoute.has(id)).length,
          onRoute: onRoute.size,
          unrepresentable: Math.max(0, ...known.map(({ unrepresentable }) => unrepresentable)),
          complete: route.parts !== null && known.length === parts.length,
          validUntil: earliest(known.map(({ validUntil }) => validUntil)),
        },
      };
    }
    for (const id of onRoute) excluded.add(id);
    route = next;
  }
}
