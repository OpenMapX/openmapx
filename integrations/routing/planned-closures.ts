import {
  angularDifference,
  bearingBetween,
  type DirectedExclusion,
  haversineDistance,
  type LngLat,
  type RoadConditionRouteImpact,
  type Route,
  type RoutingOptions,
  validityWindowHoldsAt,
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
import { type Path, passageTimes } from "./passage-times.js";

/**
 * Closures encountered while driving. The live-traffic write closes
 * edges only for a depart-now trip, so a planned trip excludes the bound
 * closures in force when reached per request: each as points on the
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

/** Each alternative starts or ends at the anchor, with its own duration. */
export interface TravelledPart {
  paths: readonly Path[];
  at: Date;
  /** Only implicit departures can omit an unconfigured planning service. */
  departNow?: boolean;
}

type Anchor = { at: Date; arriveBy: boolean };

/** What one trip has read about closures, and what it may still spend on them. */
export interface TripClosures {
  /** Further plans. */
  plans: number;
  /** Time for further reads and plans. */
  budgetMs: number;
  /** The closures did not answer: the rest of the trip does not wait for them. */
  outage: boolean;
  unconfigured?: boolean;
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
  { paths, at, departNow }: TravelledPart,
  arriveBy: boolean,
): Promise<PlannedTrafficClosures | null> {
  if (
    !paths.length ||
    paths.some(
      (p) =>
        p.duration === undefined ||
        !Number.isFinite(p.duration) ||
        p.duration < 0 ||
        p.geometry.length < 2,
    )
  )
    return null;
  const duration = Math.round(Math.max(...paths.map((p) => p.duration ?? 0)) * 1000);
  const start = arriveBy ? at.getTime() - duration : at.getTime();
  const end = arriveBy ? at.getTime() : at.getTime() + duration;
  if (!Number.isFinite(new Date(start).getTime()) || !Number.isFinite(new Date(end).getTime()))
    return null;
  const box = routesBox(paths);
  // A detour well inside an area already asked about needs no new question.
  const near = routesBox(paths, BOX_MARGIN_DEG / 2);
  if (!box || !near) return null;
  const known = trip.answers.find(
    (answer) =>
      answer.at <= start &&
      Date.parse(answer.planned.through ?? "") >= end &&
      answer.box[0] <= near[0] &&
      answer.box[1] <= near[1] &&
      answer.box[2] >= near[2] &&
      answer.box[3] >= near[3] &&
      Date.parse(answer.planned.validUntil) > Date.now(),
  );
  if (known) return known.planned;
  const operation = dataManagerOperations.getPlannedTrafficClosures;
  // For a wide depart-now trip, the live provider may not be configured
  // at all. Check the departure area within the same one-request budget.
  // Its closures are useful, but they cannot attest the rest of the trip.
  const [west, south, east, north] = box;
  const query = {
    west,
    south,
    east,
    north,
    at: new Date(start).toISOString(),
    through: new Date(end).toISOString(),
  };
  const partial = !operation.request.query.safeParse(query).success;
  if (partial) {
    const origin = paths[0]?.geometry[0];
    if (!departNow || !origin) return null;
    // Integer bounds keep the span within the API's 20 degree limit.
    const lon = Math.round(origin[0]);
    const lat = Math.round(origin[1]);
    query.west = Math.max(west, lon - 10, -180);
    query.east = Math.min(east, lon + 10, 180);
    query.south = Math.max(south, lat - 10, -90);
    query.north = Math.min(north, lat + 10, 90);
    if (!operation.request.query.safeParse(query).success) return null;
  }
  if (trip.outage || trip.unconfigured || trip.budgetMs <= 0) return null;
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
    const until = Date.parse(planned.validUntil);
    if (
      planned.at !== query.at ||
      planned.through !== query.through ||
      !(until > Date.now()) ||
      planned.closures.some((c) => !c.validity || Date.parse(c.validUntil) < until)
    )
      throw new Error("Missing closure coverage for the requested interval");
    // Reject invalid IANA zones here, before evaluating any of the routes.
    const zones = new Set<string>();
    for (const { validity } of planned.closures) {
      for (const period of [...(validity?.periods ?? []), ...(validity?.exceptions ?? [])]) {
        zones.add(period.scheduleTimezone);
      }
    }
    for (const timeZone of zones) new Intl.DateTimeFormat("en", { timeZone }).resolvedOptions();
    trip.answers.push({
      box: [query.west, query.south, query.east, query.north],
      at: start,
      planned,
    });
    return partial ? { ...planned, complete: false } : planned;
  } catch (err) {
    if (err instanceof Error && "status" in err && err.status === 501) {
      trip.unconfigured = true;
      return null;
    }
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
const CELL_OFFSET = 65_536;
const CELL_STRIDE = 131_072;
const MAX_INDEXED_SEGMENT_CELLS = 64;
const ON_ROUTE_LAT_PAD_DEG = ON_ROUTE_DISTANCE_M / 110_000 + 1e-4;

function packCell(x: number, y: number): number {
  return (x + CELL_OFFSET) * CELL_STRIDE + (y + CELL_OFFSET);
}

interface OverflowSegment {
  readonly index: number;
  readonly x0: number;
  readonly x1: number;
  readonly y0: number;
  readonly y1: number;
}

interface RouteSegmentIndex {
  readonly cells: Map<number, number[]>;
  readonly overflow: readonly OverflowSegment[];
  readonly seen: Int32Array;
  stamp: number;
  readonly canUseBBox: boolean;
  readonly minLng: number;
  readonly minLat: number;
  readonly maxLng: number;
  readonly maxLat: number;
  readonly lngPad: number;
}

function segmentIndex(geometry: readonly LngLat[]): RouteSegmentIndex {
  const cells = new Map<number, number[]>();
  const overflow: OverflowSegment[] = [];
  const segCount = Math.max(0, geometry.length - 1);
  let minLng = Number.POSITIVE_INFINITY;
  let minLat = Number.POSITIVE_INFINITY;
  let maxLng = Number.NEGATIVE_INFINITY;
  let maxLat = Number.NEGATIVE_INFINITY;
  let allSafe = segCount > 0;
  let lastKey = -1;
  let lastBucket: number[] | undefined;

  let prev = geometry[0];
  for (let i = 0; i < segCount; i++) {
    const a = prev;
    const b = geometry[i + 1];
    prev = b;
    if (!a || !b) continue;
    const ax = a[0];
    const ay = a[1];
    const bx = b[0];
    const by = b[1];
    if (
      !Number.isFinite(ax) ||
      !Number.isFinite(ay) ||
      !Number.isFinite(bx) ||
      !Number.isFinite(by)
    ) {
      allSafe = false;
      continue;
    }
    const sMinLng = Math.min(ax, bx);
    const sMaxLng = Math.max(ax, bx);
    const sMinLat = Math.min(ay, by);
    const sMaxLat = Math.max(ay, by);
    if (sMinLng < minLng) minLng = sMinLng;
    if (sMaxLng > maxLng) maxLng = sMaxLng;
    if (sMinLat < minLat) minLat = sMinLat;
    if (sMaxLat > maxLat) maxLat = sMaxLat;

    const segSafe =
      Math.abs(sMinLat) <= 85 &&
      Math.abs(sMaxLat) <= 85 &&
      Math.abs(sMinLng) <= 179.9 &&
      Math.abs(sMaxLng) <= 179.9;
    if (!segSafe) allSafe = false;

    if (ax === bx && ay === by) continue;

    const x0 = Math.floor(sMinLng / CELL_DEG);
    const x1 = Math.floor(sMaxLng / CELL_DEG);
    const y0 = Math.floor(sMinLat / CELL_DEG);
    const y1 = Math.floor(sMaxLat / CELL_DEG);
    if (!segSafe || (x1 - x0 + 1) * (y1 - y0 + 1) > MAX_INDEXED_SEGMENT_CELLS) {
      overflow.push({ index: i, x0, x1, y0, y1 });
      continue;
    }
    if (x0 === x1 && y0 === y1) {
      const key = packCell(x0, y0);
      if (key === lastKey && lastBucket) {
        lastBucket.push(i);
      } else {
        let list = cells.get(key);
        if (list) list.push(i);
        else {
          list = [i];
          cells.set(key, list);
        }
        lastKey = key;
        lastBucket = list;
      }
      continue;
    }
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        const key = packCell(x, y);
        const list = cells.get(key);
        if (list) list.push(i);
        else cells.set(key, [i]);
      }
    }
  }

  let canUseBBox = false;
  let lngPad = 0;
  if (allSafe) {
    const maxAbsLat = Math.max(Math.abs(minLat), Math.abs(maxLat)) + ON_ROUTE_LAT_PAD_DEG;
    if (maxAbsLat < 89) {
      lngPad = ON_ROUTE_DISTANCE_M / (110_000 * Math.cos((maxAbsLat * Math.PI) / 180)) + 1e-4;
      canUseBBox = true;
    }
  }

  return {
    cells,
    overflow,
    seen: new Int32Array(segCount),
    stamp: 0,
    canUseBBox,
    minLng,
    minLat,
    maxLng,
    maxLat,
    lngPad,
  };
}

/** Fraction at the closest point, or null outside the road tolerance. */
function passageFraction(p: LngLat, a: LngLat, b: LngLat): number | null {
  const k = Math.cos((p[1] * Math.PI) / 180);
  const dx = (b[0] - a[0]) * k;
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t =
    len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * k * dx + (p[1] - a[1]) * dy) / len2));
  return haversineDistance(p, [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]) <=
    ON_ROUTE_DISTANCE_M
    ? t
    : null;
}

function testSegment(
  geometry: readonly LngLat[],
  i: number,
  sampleLon: number,
  sampleLat: number,
  sampleHeading: number,
  useLngPad: boolean,
  sampleLngPad: number,
  p: LngLat,
  active?: (i: number, t: number) => boolean,
): boolean {
  // The index holds only segments that start below the last vertex.
  const a = geometry[i];
  const b = geometry[i + 1];
  if (!a || !b) return false;
  const ax = a[0];
  const ay = a[1];
  const bx = b[0];
  const by = b[1];
  if (ax === bx && ay === by) return false;
  const sMinLat = Math.min(ay, by);
  const sMaxLat = Math.max(ay, by);
  if (sampleLat < sMinLat - ON_ROUTE_LAT_PAD_DEG || sampleLat > sMaxLat + ON_ROUTE_LAT_PAD_DEG) {
    return false;
  }
  if (useLngPad) {
    const sMinLng = Math.min(ax, bx);
    const sMaxLng = Math.max(ax, bx);
    if (sampleLon < sMinLng - sampleLngPad || sampleLon > sMaxLng + sampleLngPad) {
      return false;
    }
  }
  const t = passageFraction(p, a, b);
  return (
    t !== null &&
    angularDifference(bearingBetween(a, b), sampleHeading) <= ON_ROUTE_HEADING_DEG &&
    (!active || active(i, t))
  );
}

/** Whether a route of `geometry`, indexed by `index`, passes `sample` in the direction it closes. */
function travels(
  geometry: readonly LngLat[],
  index: RouteSegmentIndex,
  sample: Sample,
  active?: (i: number, t: number) => boolean,
): boolean {
  if (geometry.length < 2) return false;
  const sampleLon = sample.lon;
  const sampleLat = sample.lat;
  if (!Number.isFinite(sampleLon) || !Number.isFinite(sampleLat)) return false;

  if (index.canUseBBox) {
    if (
      sampleLat < index.minLat - ON_ROUTE_LAT_PAD_DEG ||
      sampleLat > index.maxLat + ON_ROUTE_LAT_PAD_DEG ||
      sampleLon < index.minLng - index.lngPad ||
      sampleLon > index.maxLng + index.lngPad
    ) {
      return false;
    }
  }

  let stamp = index.stamp + 1;
  if (stamp >= 0x7fff_ffff) {
    index.seen.fill(0);
    stamp = 1;
  }
  index.stamp = stamp;
  const seen = index.seen;

  let useLngPad = index.canUseBBox;
  let sampleLngPad = index.lngPad;
  if (!useLngPad) {
    const sampleAbsLat = Math.abs(sampleLat) + ON_ROUTE_LAT_PAD_DEG;
    if (sampleAbsLat < 89) {
      useLngPad = true;
      sampleLngPad =
        ON_ROUTE_DISTANCE_M / (110_000 * Math.cos((sampleAbsLat * Math.PI) / 180)) + 1e-4;
    }
  }
  let p: LngLat | undefined;

  const cx = Math.floor(sampleLon / CELL_DEG);
  const cy = Math.floor(sampleLat / CELL_DEG);
  if (Math.abs(cx) <= 40_000 && Math.abs(cy) <= 20_000) {
    for (let x = cx - 1; x <= cx + 1; x++) {
      for (let y = cy - 1; y <= cy + 1; y++) {
        const bucket = index.cells.get(packCell(x, y));
        if (!bucket) continue;
        p ??= [sampleLon, sampleLat];
        for (let k = 0; k < bucket.length; k++) {
          const i = bucket[k];
          if (i === undefined || seen[i] === stamp) continue;
          seen[i] = stamp;
          if (
            testSegment(
              geometry,
              i,
              sampleLon,
              sampleLat,
              sample.heading,
              useLngPad,
              sampleLngPad,
              p,
              active,
            )
          ) {
            return true;
          }
        }
      }
    }
  }

  if (index.overflow.length > 0) {
    for (let k = 0; k < index.overflow.length; k++) {
      const seg = index.overflow[k];
      if (!seg || seg.x1 < cx - 1 || seg.x0 > cx + 1 || seg.y1 < cy - 1 || seg.y0 > cy + 1) {
        continue;
      }
      if (seen[seg.index] === stamp) continue;
      seen[seg.index] = stamp;
      p ??= [sampleLon, sampleLat];
      if (
        testSegment(
          geometry,
          seg.index,
          sampleLon,
          sampleLat,
          sample.heading,
          useLngPad,
          sampleLngPad,
          p,
          active,
        )
      ) {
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
  anchor?: Anchor,
): Map<string, Sample[]> {
  const hits = new Map<string, Sample[]>();
  if (closures.length === 0) return hits;
  for (const route of routes) {
    if (route.geometry.length < 2) continue;
    const index = segmentIndex(route.geometry);
    const times = anchor
      ? passageTimes(
          route,
          anchor.at.getTime() - (anchor.arriveBy ? Math.round((route.duration ?? 0) * 1000) : 0),
        )
      : undefined;
    for (const closure of closures) {
      const window = closure.validity;
      const active =
        times && window
          ? (i: number, t: number) => {
              const start = times[i],
                end = times[i + 1];
              return (
                start !== undefined &&
                end !== undefined &&
                validityWindowHoldsAt(window, new Date(Math.round(start + (end - start) * t)))
              );
            }
          : undefined;
      let known = hits.get(closure.id);
      for (const s of closure.samples) {
        if (!travels(route.geometry, index, s, active)) continue;
        if (!known) {
          known = [];
          hits.set(closure.id, known);
        }
        if (!known.includes(s)) known.push(s);
      }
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
   * say.
   */
  parts: (result: T) => TravelledPart[] | null;
  options: RoutingOptions;
  plan: (options: RoutingOptions) => Promise<T>;
  /** Further plans left to a later route of the same trip. */
  keepPlans?: number;
}

/**
 * Checks the route of `first` for the closures in force at each
 * directed crossing and plans again around all it met so far, until a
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
    const arriveBy = Boolean(input.options.arriveBy);
    const answers = await spend(() =>
      Promise.all(parts.map((part) => readPlannedClosures(ctx, trip, part, arriveBy))),
    );

    const known = answers.filter((answer) => answer !== null);
    const shadow = known.some(({ mode }) => mode !== "active");
    const onRoute = new Set<string>();
    const added: DirectedExclusion[] = [];
    for (const [index, { paths, at }] of parts.entries()) {
      const closures = answers[index]?.closures ?? [];
      const travelled = closuresOnRoutes(paths, closures, { at, arriveBy });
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
          complete:
            route.parts !== null &&
            parts.every((part, index) =>
              answers[index]
                ? answers[index]?.complete !== false
                : Boolean(part.departNow && trip.unconfigured),
            ),
          validUntil: earliest(known.map(({ validUntil }) => validUntil)),
        },
      };
    }
    for (const id of onRoute) excluded.add(id);
    route = next;
  }
}
