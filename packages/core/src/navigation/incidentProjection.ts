import {
  type ContributingRecord,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import {
  roadConditionDeadline,
  roadConditionExpired,
} from "../road-conditions/roadConditionDeadline";
import { closesRoadForCars, effectInForceAt } from "../road-conditions/roadConditionEffects";
import { isUnconfirmedCrowd } from "../road-conditions/travellerRules";
import type { LngLat } from "../types/geometry";
import type {
  LocalizedText,
  RoadConditionEvent,
  RoadConditionSeverityLabel,
} from "../types/roadConditions";
import type { RouteStep, TravelMode } from "../types/routing";
import { haversineDistance } from "../utils/coordinates";
import { indexAt } from "../utils/indexAt";
import { numberAt } from "../utils/numberAt";
import type { RoadAlert } from "./alerts";
import { angularDifference, bearingBetween, routeBearingAt } from "./bearing";
import { type IncidentImpact, incidentImpacts } from "./incidentImpact";
import {
  isSphericalCapPrunable,
  matcherBoundingCap,
  type PreparedRouteMatcher,
  prepareRouteMatcher,
  routeMatcherFor,
  type SphericalBoundingCap,
  snapPreparedRoute,
  snapPreparedRouteWithin,
  sphericalAngleBetween,
  sphericalCapLowerBoundMeters,
  sphericalUnitVector,
} from "./routeMatcher";

/** A road-condition event projected onto the active route as an approach alert. */
export interface IncidentAlert extends RoadAlert, ContributingRecord {
  type: "traffic_incident";
  /** Registry kind and type of the situation. */
  kind: string;
  eventType: string;
  severity: RoadConditionSeverityLabel;
  /** Where the situation came from; `crowd` marks a report a driver can vote on. */
  origin: RoadConditionEvent["origin"];
  headline?: LocalizedText;
  /** Provider display relationship, retained for route-layer grouping only. */
  groupId?: string;
  /** Estimated delay in seconds this incident adds, where the source reports it. */
  delaySeconds?: number;
  /** An effect in force at the evaluation instant closes the road to cars. */
  closesRoad: boolean;
  /**
   * What it does to the traveller and when, for a trip that keeps it longer
   * than the answer is new: `incidentAt` judges it at each use. Present when the
   * projection was told how the trip travels.
   */
  impacts?: IncidentImpact[];
  /** Somebody reported it and nobody confirmed it: it may be mentioned as a report alone. */
  unconfirmed?: true;
  /**
   * From this instant on nobody may be warned of it, whether or not a newer
   * answer came. Absent when its source states none.
   */
  expiresAtMs?: number;
  /** Original affected-road geometry, retained for navigation-map rendering. */
  geometry: RoadConditionEvent["geometry"];
  approach: { leadSec: number; minM: number; maxM: number };
}

/** Severity-scaled approach windows: critical incidents announce earlier/farther. */
const SEVERITY_APPROACH: Record<
  RoadConditionSeverityLabel,
  { leadSec: number; minM: number; maxM: number }
> = {
  critical: { leadSec: 30, minM: 600, maxM: 2500 },
  major: { leadSec: 20, minM: 400, maxM: 1500 },
  moderate: { leadSec: 14, minM: 250, maxM: 1000 },
  minor: { leadSec: 10, minM: 150, maxM: 600 },
  none: { leadSec: 10, minM: 150, maxM: 600 },
  unknown: { leadSec: 12, minM: 200, maxM: 800 },
};

/** The delay a situation's delay effect in force at `at`, judged at `clock`, reports, in seconds. */
function delaySecondsOf(event: RoadConditionEvent, at: Date, clock: Date): number | undefined {
  for (const effect of event.effects) {
    if (effect.kind !== "delay" || effect.delay?.unit !== "s") continue;
    if (effectInForceAt(event, effect, at, clock)) return effect.delay.value;
  }
  return undefined;
}

/** Whether an effect of the situation in force at `at`, judged at `clock`, closes the road to cars. */
function closesRoadAt(event: RoadConditionEvent, at: Date, clock: Date): boolean {
  return event.effects.some(
    (effect) => closesRoadForCars(effect) && effectInForceAt(event, effect, at, clock),
  );
}

export interface ProjectEventsOptions {
  /** Maximum distance between affected geometry and the routed carriageway. */
  corridorMeters?: number;
  lookaheadMeters?: number;
  /** Route-step road names/refs used to reject nearby parallel roads. */
  routeSteps?: RouteStep[];
  /** Minimum sustained line overlap for long affected geometries. */
  minLineOverlapMeters?: number;
  directionToleranceDegrees?: number;
  /**
   * The caller's prepared index for `routeGeometry`. It belongs to the route,
   * not to any one call, so a caller ticking this repeatedly (e.g. navigation
   * re-evaluating incidents on every fix) should build it once when the route
   * is selected or replaced and pass the same object every time; omit it and
   * one is prepared (and cached) here instead.
   */
  routeMatcher?: PreparedRouteMatcher;
  /** The instant a situation's effects are evaluated at; default now. */
  now?: Date;
  /** How the trip travels; with it each alert carries what it does to that traveller, and when. */
  mode?: TravelMode;
  /**
   * The wall clock a planned start is weighed against: an effect announced
   * for later counts at an evaluation instant inside its window while its
   * start is still ahead of this. A situation whose deadline it has passed is
   * left out. Default the present.
   */
  clock?: Date;
}

const DEFAULT_CORRIDOR_M = 20;
const DEFAULT_LOOKAHEAD_M = 25_000;
const DEFAULT_MIN_LINE_OVERLAP_M = 75;
const MIN_SHORT_LINE_OVERLAP_M = 8;
const LINE_OVERLAP_FRACTION = 0.25;
const MAX_SEGMENT_SAMPLES = 64;
const TARGET_SAMPLE_LENGTH_M = 30;
const DEFAULT_DIRECTION_TOLERANCE_DEG = 60;

interface RouteCandidate {
  coord: LngLat;
  alongMeters: number;
  routeBearing: number;
}

/** Every [lon,lat] position in a GeoJSON geometry (incl. GeometryCollection). */
function flattenPositions(geometry: RoadConditionEvent["geometry"]): LngLat[] {
  const out: LngLat[] = [];
  const walk = (coordinates: unknown): void => {
    if (!Array.isArray(coordinates)) return;
    if (typeof coordinates[0] === "number" && typeof coordinates[1] === "number") {
      out.push([coordinates[0], coordinates[1]]);
      return;
    }
    for (const child of coordinates) walk(child);
  };
  if (geometry.type === "GeometryCollection") {
    for (const child of geometry.geometries) {
      for (const position of flattenPositions(child)) out.push(position);
    }
  } else {
    walk(geometry.coordinates);
  }
  return out;
}

/** Genuine affected-road line strings, excluding point endpoints and polygon rings. */
function lineStrings(geometry: RoadConditionEvent["geometry"]): LngLat[][] {
  if (geometry.type === "LineString") return [geometry.coordinates as LngLat[]];
  if (geometry.type === "MultiLineString") return geometry.coordinates as LngLat[][];
  if (geometry.type === "GeometryCollection") return geometry.geometries.flatMap(lineStrings);
  return [];
}

function normalizeRoadName(name: string): string {
  return name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function roadNameKeys(name: string): string[] {
  return [name, ...name.split(/[/,;|]/)]
    .map(normalizeRoadName)
    .filter((key, index, keys) => key.length > 0 && keys.indexOf(key) === index);
}

/** Every name and number a situation gives its roads, in every language. */
function eventRoadNames(event: RoadConditionEvent): Set<string> {
  return new Set(
    (event.roads ?? []).flatMap((road) => [
      ...(road.name ?? []).flatMap((name) => roadNameKeys(name.text)),
      ...(road.ref ? roadNameKeys(road.ref) : []),
    ]),
  );
}

const STEP_MATCH_TOLERANCE_M = 5;
const STEP_LEAF_SIZE = 4;
const STEP_CAP_FLOOR_RADIANS = 1e-8;
const STEP_MIN_CENTRE_MAGNITUDE = 1e-9;

interface StepEntry {
  readonly matcher: PreparedRouteMatcher;
  readonly roadNames: readonly string[];
  nameKeys: string[] | undefined;
  readonly cap: SphericalBoundingCap | null;
}

interface StepSpatialIndex {
  readonly total: number;
  readonly unbounded: StepEntry[];
  readonly bounded: StepEntry[];
  readonly nodeX: Float64Array;
  readonly nodeY: Float64Array;
  readonly nodeZ: Float64Array;
  readonly nodeR: Float64Array;
  readonly nodeLo: Int32Array;
  readonly nodeHi: Int32Array;
  readonly nodeLeft: Int32Array;
  readonly nodeRight: Int32Array;
  readonly root: number;
}

function stepNameKeysOf(roadNames: readonly string[]): string[] {
  const keys = new Set<string>();
  for (const name of roadNames) {
    for (const key of roadNameKeys(name)) keys.add(key);
  }
  return [...keys];
}

/**
 * One prepared spherical index per eligible named step (road names present,
 * at least two coordinates), organized in a conservative spherical-cap BVH so
 * road-name queries prune distant steps in O(log S) while preserving exact
 * deviation parity with scanning every step. `prepareRouteMatcher` itself
 * caches on the step's coordinate array identity, so repeated ticks rebuild
 * no step matchers.
 */
function prepareStepIndex(steps: RouteStep[] | undefined): StepSpatialIndex | null {
  if (!steps?.length) return null;
  const bounded: StepEntry[] = [];
  const unbounded: StepEntry[] = [];
  for (const step of steps) {
    if (!step.roadNames?.length || step.coordinates.length < 2) continue;
    const matcher = prepareRouteMatcher(step.coordinates);
    const cap = matcherBoundingCap(matcher);
    const entry: StepEntry = {
      matcher,
      roadNames: step.roadNames,
      nameKeys: undefined,
      cap,
    };
    if (cap) bounded.push(entry);
    else unbounded.push(entry);
  }
  const total = bounded.length + unbounded.length;
  if (total === 0) return null;

  if (bounded.length === 0) {
    const emptyF = new Float64Array(0);
    const emptyI = new Int32Array(0);
    return {
      total,
      unbounded,
      bounded,
      nodeX: emptyF,
      nodeY: emptyF,
      nodeZ: emptyF,
      nodeR: emptyF,
      nodeLo: emptyI,
      nodeHi: emptyI,
      nodeLeft: emptyI,
      nodeRight: emptyI,
      root: -1,
    };
  }

  const minLeaf = (STEP_LEAF_SIZE + 1) >> 1;
  const capacity = 2 * Math.ceil(bounded.length / minLeaf) + 2;
  const nodeX = new Float64Array(capacity);
  const nodeY = new Float64Array(capacity);
  const nodeZ = new Float64Array(capacity);
  const nodeR = new Float64Array(capacity);
  const nodeLo = new Int32Array(capacity);
  const nodeHi = new Int32Array(capacity);
  const nodeLeft = new Int32Array(capacity).fill(-1);
  const nodeRight = new Int32Array(capacity).fill(-1);
  let nodeCount = 0;

  const combine = (node: number, left: number, right: number): void => {
    const ax = numberAt(nodeX, left);
    const ay = numberAt(nodeY, left);
    const az = numberAt(nodeZ, left);
    const ar = numberAt(nodeR, left);
    const bx = numberAt(nodeX, right);
    const by = numberAt(nodeY, right);
    const bz = numberAt(nodeZ, right);
    const br = numberAt(nodeR, right);
    const mx = ax + bx;
    const my = ay + by;
    const mz = az + bz;
    const mag = Math.sqrt(mx * mx + my * my + mz * mz);
    if (!(mag > STEP_MIN_CENTRE_MAGNITUDE)) {
      nodeX[node] = ax;
      nodeY[node] = ay;
      nodeZ[node] = az;
      nodeR[node] = Math.PI;
      return;
    }
    const cx = mx / mag;
    const cy = my / mag;
    const cz = mz / mag;
    const ra = sphericalAngleBetween(cx, cy, cz, ax, ay, az) + ar;
    const rb = sphericalAngleBetween(cx, cy, cz, bx, by, bz) + br;
    nodeX[node] = cx;
    nodeY[node] = cy;
    nodeZ[node] = cz;
    nodeR[node] = Math.min(Math.PI, Math.max(ra, rb) + STEP_CAP_FLOOR_RADIANS);
  };

  const build = (lo: number, hi: number): number => {
    const node = nodeCount++;
    nodeLo[node] = lo;
    nodeHi[node] = hi;
    if (hi - lo <= STEP_LEAF_SIZE) {
      const firstCap = bounded[lo]?.cap;
      if (!firstCap) {
        nodeR[node] = Math.PI;
        return node;
      }
      let cx = firstCap.x;
      let cy = firstCap.y;
      let cz = firstCap.z;
      let r = firstCap.r;
      for (let i = lo + 1; i < hi; i++) {
        const cap = bounded[i]?.cap;
        if (!cap) {
          r = Math.PI;
          break;
        }
        const mx = cx + cap.x;
        const my = cy + cap.y;
        const mz = cz + cap.z;
        const mag = Math.sqrt(mx * mx + my * my + mz * mz);
        if (!(mag > STEP_MIN_CENTRE_MAGNITUDE)) {
          r = Math.PI;
          break;
        }
        const nx = mx / mag;
        const ny = my / mag;
        const nz = mz / mag;
        const ra = sphericalAngleBetween(nx, ny, nz, cx, cy, cz) + r;
        const rb = sphericalAngleBetween(nx, ny, nz, cap.x, cap.y, cap.z) + cap.r;
        cx = nx;
        cy = ny;
        cz = nz;
        r = Math.max(ra, rb) + STEP_CAP_FLOOR_RADIANS;
      }
      nodeX[node] = cx;
      nodeY[node] = cy;
      nodeZ[node] = cz;
      nodeR[node] = Math.min(Math.PI, r);
      return node;
    }
    const mid = (lo + hi) >> 1;
    const left = build(lo, mid);
    const right = build(mid, hi);
    nodeLeft[node] = left;
    nodeRight[node] = right;
    combine(node, left, right);
    return node;
  };

  const root = build(0, bounded.length);
  return {
    total,
    unbounded,
    bounded,
    nodeX,
    nodeY,
    nodeZ,
    nodeR,
    nodeLo,
    nodeHi,
    nodeLeft,
    nodeRight,
    root,
  };
}

/** Reject only when both sides identify a road and those identities disagree. */
function roadMatches(
  eventNames: Set<string>,
  stepIndex: StepSpatialIndex | null,
  coord: LngLat,
): boolean {
  if (eventNames.size === 0 || !stepIndex) return true;

  let bestDist = Number.POSITIVE_INFINITY;
  let hasNaN = false;
  const candidates: Array<{ deviation: number; entry: StepEntry }> = [];

  const evaluate = (entry: StepEntry): void => {
    const deviation = snapPreparedRouteWithin(
      entry.matcher,
      coord,
      bestDist + STEP_MATCH_TOLERANCE_M,
    ).deviationMeters;
    if (Number.isNaN(deviation)) {
      hasNaN = true;
      return;
    }
    if (deviation < bestDist) bestDist = deviation;
    if (deviation <= bestDist + STEP_MATCH_TOLERANCE_M) {
      candidates.push({ deviation, entry });
    }
  };

  for (const entry of stepIndex.unbounded) evaluate(entry);

  if (!hasNaN && stepIndex.root >= 0) {
    if (!Number.isFinite(coord[0]) || !Number.isFinite(coord[1])) {
      for (const entry of stepIndex.bounded) evaluate(entry);
    } else {
      const [qx, qy, qz] = sphericalUnitVector(coord);
      const visit = (node: number): void => {
        if (hasNaN) return;
        const left = indexAt(stepIndex.nodeLeft, node);
        if (left < 0) {
          const hi = indexAt(stepIndex.nodeHi, node);
          for (let i = indexAt(stepIndex.nodeLo, node); i < hi; i++) {
            const entry = stepIndex.bounded[i];
            if (!entry?.cap) continue;
            const bound = sphericalCapLowerBoundMeters(
              qx,
              qy,
              qz,
              entry.cap.x,
              entry.cap.y,
              entry.cap.z,
              entry.cap.r,
            );
            if (isSphericalCapPrunable(bound, bestDist + STEP_MATCH_TOLERANCE_M)) continue;
            evaluate(entry);
            if (hasNaN) return;
          }
          return;
        }
        const right = indexAt(stepIndex.nodeRight, node);
        const boundL = sphericalCapLowerBoundMeters(
          qx,
          qy,
          qz,
          numberAt(stepIndex.nodeX, left),
          numberAt(stepIndex.nodeY, left),
          numberAt(stepIndex.nodeZ, left),
          numberAt(stepIndex.nodeR, left),
        );
        const boundR = sphericalCapLowerBoundMeters(
          qx,
          qy,
          qz,
          numberAt(stepIndex.nodeX, right),
          numberAt(stepIndex.nodeY, right),
          numberAt(stepIndex.nodeZ, right),
          numberAt(stepIndex.nodeR, right),
        );
        const firstNode = boundL <= boundR ? left : right;
        const secondNode = boundL <= boundR ? right : left;
        const firstBound = Math.min(boundL, boundR);
        const secondBound = Math.max(boundL, boundR);
        if (!isSphericalCapPrunable(firstBound, bestDist + STEP_MATCH_TOLERANCE_M)) {
          visit(firstNode);
        }
        if (!hasNaN && !isSphericalCapPrunable(secondBound, bestDist + STEP_MATCH_TOLERANCE_M)) {
          visit(secondNode);
        }
      };

      const rootBound = sphericalCapLowerBoundMeters(
        qx,
        qy,
        qz,
        numberAt(stepIndex.nodeX, stepIndex.root),
        numberAt(stepIndex.nodeY, stepIndex.root),
        numberAt(stepIndex.nodeZ, stepIndex.root),
        numberAt(stepIndex.nodeR, stepIndex.root),
      );
      if (!isSphericalCapPrunable(rootBound, bestDist + STEP_MATCH_TOLERANCE_M)) {
        visit(stepIndex.root);
      }
    }
  }

  if (hasNaN) return true;
  const cutoff = bestDist + STEP_MATCH_TOLERANCE_M;
  let hasAnyRouteName = false;
  for (const candidate of candidates) {
    if (candidate.deviation > cutoff) continue;
    candidate.entry.nameKeys ??= stepNameKeysOf(candidate.entry.roadNames);
    for (const key of candidate.entry.nameKeys) {
      hasAnyRouteName = true;
      if (eventNames.has(key)) return true;
    }
  }
  return !hasAnyRouteName;
}

interface EventDirection {
  hasDirection: boolean;
  bidirectional: boolean;
  bearings: number[];
}

function cardinalBearing(direction: string): number | null {
  const value = direction.trim().toLowerCase();
  if (/^(n|north|northbound|nord|nordwaerts|nordwärts)$/.test(value)) return 0;
  if (/^(e|east|eastbound|ost|ostwaerts|ostwärts)$/.test(value)) return 90;
  if (/^(s|south|southbound|sued|süd|suedwaerts|südwärts)$/.test(value)) return 180;
  if (/^(w|west|westbound|westwaerts|westwärts)$/.test(value)) return 270;
  return null;
}

const COMPASS_BEARING: Record<string, number> = {
  N: 0,
  NE: 45,
  E: 90,
  SE: 135,
  S: 180,
  SW: 225,
  W: 270,
  NW: 315,
};

/**
 * The direction a situation affects: both ways, a compass bearing, or a
 * direction the source named in words. A direction the source gave only
 * relative to the road (positive/negative) has no bearing here; on a line
 * situation, the line's own direction stands in for it.
 */
function eventDirection(event: RoadConditionEvent): EventDirection {
  const d = event.direction;
  if (!d || (d.value === "unknown" && !d.compass && !d.text)) {
    return { hasDirection: false, bidirectional: false, bearings: [] };
  }
  if (d.value === "both") return { hasDirection: true, bidirectional: true, bearings: [] };
  const bearing =
    d.compass !== undefined
      ? (COMPASS_BEARING[d.compass] ?? null)
      : d.text !== undefined
        ? cardinalBearing(d.text)
        : null;
  return { hasDirection: true, bidirectional: false, bearings: bearing === null ? [] : [bearing] };
}

function directionMatches(
  direction: EventDirection,
  routeBearing: number,
  fallbackLineBearing: number | null,
  tolerance: number,
): boolean {
  if (!direction.hasDirection || direction.bidirectional) return true;
  if (direction.bearings.length > 0) {
    return direction.bearings.some(
      (incidentBearing) => angularDifference(incidentBearing, routeBearing) <= tolerance,
    );
  }
  // Some feeds use opaque direction codes (e.g. f/b). On line events, the
  // encoded line direction supplies the missing bearing; a point cannot.
  return (
    fallbackLineBearing === null ||
    angularDifference(fallbackLineBearing, routeBearing) <= tolerance
  );
}

function pointCandidate(
  event: RoadConditionEvent,
  matcher: PreparedRouteMatcher,
  currentAlongMeters: number,
  corridor: number,
  lookahead: number,
  stepIndex: StepSpatialIndex | null,
  tolerance: number,
): RouteCandidate | null {
  const names = eventRoadNames(event);
  const direction = eventDirection(event);
  let best: RouteCandidate | null = null;
  for (const coord of flattenPositions(event.geometry)) {
    const snap = snapPreparedRoute(matcher, coord);
    if (snap.deviationMeters > corridor) continue;
    const ahead = snap.alongMeters - currentAlongMeters;
    if (ahead <= 0 || ahead > lookahead) continue;
    if (!roadMatches(names, stepIndex, snap.snapped)) continue;
    const routeBearing = routeBearingAt(matcher.geometry, snap.segmentIndex);
    if (!directionMatches(direction, routeBearing, null, tolerance)) continue;
    if (!best || snap.alongMeters < best.alongMeters) {
      best = { coord, alongMeters: snap.alongMeters, routeBearing };
    }
  }
  return best;
}

function lineCandidate(
  event: RoadConditionEvent,
  lines: LngLat[][],
  matcher: PreparedRouteMatcher,
  currentAlongMeters: number,
  corridor: number,
  lookahead: number,
  stepIndex: StepSpatialIndex | null,
  minLineOverlap: number,
  tolerance: number,
): RouteCandidate | null {
  const names = eventRoadNames(event);
  const direction = eventDirection(event);
  let totalLength = 0;
  let matchedLength = 0;
  let best: RouteCandidate | null = null;

  for (const line of lines) {
    for (let index = 0; index < line.length - 1; index++) {
      const start = line[index];
      const end = line[index + 1];
      if (!start || !end) continue;
      const segmentLength = haversineDistance(start, end);
      if (segmentLength <= 0) continue;
      totalLength += segmentLength;
      const samples = Math.min(
        MAX_SEGMENT_SAMPLES,
        Math.max(1, Math.ceil(segmentLength / TARGET_SAMPLE_LENGTH_M)),
      );
      const sampleLength = segmentLength / samples;
      const lineBearing = bearingBetween(start, end);
      for (let sample = 0; sample < samples; sample++) {
        const ratio = (sample + 0.5) / samples;
        const coord: LngLat = [
          start[0] + (end[0] - start[0]) * ratio,
          start[1] + (end[1] - start[1]) * ratio,
        ];
        const snap = snapPreparedRoute(matcher, coord);
        if (snap.deviationMeters > corridor) continue;
        const routeBearing = routeBearingAt(matcher.geometry, snap.segmentIndex);
        if (!directionMatches(direction, routeBearing, lineBearing, tolerance)) continue;
        matchedLength += sampleLength;
        const ahead = snap.alongMeters - currentAlongMeters;
        if (ahead <= 0 || ahead > lookahead) continue;
        if (!best || snap.alongMeters < best.alongMeters) {
          best = { coord, alongMeters: snap.alongMeters, routeBearing };
        }
      }
    }
  }

  const requiredOverlap = Math.min(
    minLineOverlap,
    Math.max(MIN_SHORT_LINE_OVERLAP_M, totalLength * LINE_OVERLAP_FRACTION),
  );
  return best && matchedLength >= requiredOverlap && roadMatches(names, stepIndex, best.coord)
    ? best
    : null;
}

/**
 * Match road-condition events to the actual routed carriageway. Line events
 * must overlap the route for a sustained distance; point events use a tight
 * corridor. When feeds provide road identities or travel direction, both must
 * agree with the nearest route step. This excludes adjacent exits, parallel
 * roads, and opposite motorway carriageways rather than treating a broad bbox
 * or a single nearest point as route relevance.
 */
export function projectEventsToRoute(
  events: RoadConditionEvent[],
  routeGeometry: LngLat[],
  currentAlongMeters: number,
  opts: ProjectEventsOptions = {},
): IncidentAlert[] {
  if (routeGeometry.length < 2) return [];
  const corridor = opts.corridorMeters ?? DEFAULT_CORRIDOR_M;
  const lookahead = opts.lookaheadMeters ?? DEFAULT_LOOKAHEAD_M;
  const minLineOverlap = opts.minLineOverlapMeters ?? DEFAULT_MIN_LINE_OVERLAP_M;
  const tolerance = opts.directionToleranceDegrees ?? DEFAULT_DIRECTION_TOLERANCE_DEG;

  // One index for the route, shared by every event this call evaluates, and
  // one spherical BVH over eligible named steps, shared by every road-identity
  // check any of those events triggers.
  const matcher = routeMatcherFor(routeGeometry, opts.routeMatcher);
  const stepIndex = prepareStepIndex(opts.routeSteps);
  const now = opts.now ?? new Date();
  const clock = opts.clock ?? new Date();

  const out: IncidentAlert[] = [];
  for (const event of events) {
    if (roadConditionExpired(event, clock.getTime())) continue;
    const lines = lineStrings(event.geometry);
    const candidate =
      lines.length > 0
        ? lineCandidate(
            event,
            lines,
            matcher,
            currentAlongMeters,
            corridor,
            lookahead,
            stepIndex,
            minLineOverlap,
            tolerance,
          )
        : pointCandidate(
            event,
            matcher,
            currentAlongMeters,
            corridor,
            lookahead,
            stepIndex,
            tolerance,
          );
    if (!candidate) continue;
    const delay = delaySecondsOf(event, now, clock);
    const expiresAtMs = roadConditionDeadline(event);
    out.push({
      id: event.id,
      ...(event.contributors === undefined
        ? {}
        : { contributors: snapshotContributors(event.contributors) }),
      type: "traffic_incident",
      coord: candidate.coord,
      alongMeters: candidate.alongMeters,
      kind: event.kind,
      eventType: event.type,
      severity: event.severity.label,
      origin: event.origin,
      ...(event.headline ? { headline: event.headline } : {}),
      ...(event.groupId ? { groupId: event.groupId } : {}),
      ...(delay !== undefined ? { delaySeconds: delay } : {}),
      closesRoad: !isUnconfirmedCrowd(event) && closesRoadAt(event, now, clock),
      ...(opts.mode ? { impacts: incidentImpacts(event, opts.mode, clock) } : {}),
      ...(isUnconfirmedCrowd(event) ? { unconfirmed: true } : {}),
      ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
      geometry: event.geometry,
      approach: SEVERITY_APPROACH[event.severity.label],
    });
  }
  out.sort((a, b) => a.alongMeters - b.alongMeters);
  return out;
}
