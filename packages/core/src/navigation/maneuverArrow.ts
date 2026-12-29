import type { LngLat } from "../types/geometry";
import type { TravelMode } from "../types/routing";
import { bearingBetween } from "./bearing";
import { distanceAtVertex, positionAt } from "./deadReckon";
import { LANE_ENTRY_M, type LanePath, laneOffsetAt } from "./lanePath";

/** How much route the arrow shows before / after the maneuver point. */
export interface ManeuverArrowSpans {
  before: number;
  after: number;
}

const MODE_SPANS: Record<string, ManeuverArrowSpans> = {
  driving: { before: 60, after: 40 },
  motorcycle: { before: 60, after: 40 },
  walking: { before: 30, after: 20 },
  cycling: { before: 30, after: 20 },
};

/** A route must be at least this long for an arrow to make sense on it. */
const MIN_ROUTE_METERS = 10;

/** Spans for the ground travel mode: motorised modes show more road. */
export function maneuverArrowSpans(mode: TravelMode): ManeuverArrowSpans {
  return MODE_SPANS[mode] ?? { before: 30, after: 20 };
}

/**
 * The polyline between two along-route distances: interpolated endpoints plus
 * every route vertex strictly between them.
 */
function sliceBetween(
  geometry: LngLat[],
  cum: number[],
  fromMeters: number,
  toMeters: number,
): LngLat[] {
  const start = positionAt(geometry, cum, fromMeters).point;
  const points: LngLat[] = [start];
  const maxInterior = geometry.length - 2;
  if (maxInterior >= 1 && fromMeters < toMeters) {
    let lo = 1;
    let hi = maxInterior + 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (distanceAtVertex(cum, mid) <= fromMeters) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i <= maxInterior; i++) {
      const along = distanceAtVertex(cum, i);
      if (along <= fromMeters) continue;
      if (along >= toMeters) break;
      const vertex = geometry[i];
      if (vertex) points.push(vertex);
    }
  }
  const end = positionAt(geometry, cum, toMeters).point;
  const last = points.at(-1) ?? start;
  if (last[0] !== end[0] || last[1] !== end[1]) points.push(end);
  return points;
}

/**
 * The route-following arrow through a maneuver point: the vertices between
 * `spans.before` metres upstream and `spans.after` metres downstream, clamped
 * to the route ends. `null` when the route is too short to carry an arrow.
 */
export function maneuverArrowLine(
  geometry: LngLat[],
  cum: number[],
  alongMeters: number,
  spans: ManeuverArrowSpans,
): LngLat[] | null {
  const total = distanceAtVertex(cum, cum.length - 1);
  if (total < MIN_ROUTE_METERS) return null;
  const from = Math.max(alongMeters - spans.before, 0);
  const to = Math.min(alongMeters + spans.after, total);
  const line = sliceBetween(geometry, cum, from, to);
  return line.length >= 2 ? line : null;
}

/** Bearing (degrees from north) of the arrow's last segment: the arrowhead's rotation. */
export function maneuverArrowTipBearing(line: LngLat[]): number {
  const from = line.at(-2);
  const to = line.at(-1);
  // An arrow line always has two points; without them there is no direction to point in.
  if (!from || !to) return 0;
  return bearingBetween(from, to);
}

/** How far either way `smoothArrowLine` averages: enough to iron out a lane-wide step. */
const SMOOTH_RADIUS_M = 8;
const SMOOTH_STEP_M = 1;

/**
 * The arrow line with its sub-lane wiggles ironed out. Routes step sideways
 * where a road splits into two carriageways or gains a turn lane, often just
 * before the junction, and the wide arrow shows each step as a zig-zag. The
 * line is resampled every metre and each point averaged with its neighbours
 * up to `radiusMeters` either way, fewer towards the ends, so both ends and
 * the head's direction stay put. Corners round off by a metre or two, the way
 * a car drives them.
 */
export function smoothArrowLine(line: LngLat[], radiusMeters = SMOOTH_RADIUS_M): LngLat[] {
  const first = line[0];
  const last = line.at(-1);
  if (!first || !last || line.length < 3) return line;
  const cos = Math.cos((first[1] * Math.PI) / 180);
  const k = (Math.PI / 180) * EARTH_RADIUS_M;
  const local = line.map(([lng, lat]): XY => [(lng - first[0]) * k * cos, (lat - first[1]) * k]);

  // Resample every SMOOTH_STEP_M, keeping the far end.
  const samples: XY[] = [local[0] as XY];
  const along: number[] = [0];
  let walked = 0;
  let next = SMOOTH_STEP_M;
  for (let i = 1; i < local.length; i++) {
    const a = local[i - 1] as XY;
    const b = local[i] as XY;
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    while (next < walked + length) {
      const t = (next - walked) / length;
      samples.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
      along.push(next);
      next += SMOOTH_STEP_M;
    }
    walked += length;
  }
  if (walked < 2 * SMOOTH_STEP_M) return line;
  if (walked - (along.at(-1) as number) < SMOOTH_STEP_M / 2) {
    samples.pop();
    along.pop();
  }
  samples.push(local.at(-1) as XY);
  along.push(walked);

  const smoothed = samples.map((point, i): LngLat => {
    const at = along[i] as number;
    const reach = Math.min(radiusMeters, at, walked - at);
    if (reach < SMOOTH_STEP_M) return [first[0] + point[0] / (k * cos), first[1] + point[1] / k];
    let x = 0;
    let y = 0;
    let weights = 0;
    for (let j = 0; j < samples.length; j++) {
      const d = Math.abs((along[j] as number) - at);
      if (d > reach) continue;
      const w = 1 - d / (reach + SMOOTH_STEP_M);
      const p = samples[j] as XY;
      x += p[0] * w;
      y += p[1] * w;
      weights += w;
    }
    return [first[0] + x / weights / (k * cos), first[1] + y / weights / k];
  });
  smoothed[0] = first;
  smoothed[smoothed.length - 1] = last;
  return smoothed;
}

const EARTH_RADIUS_M = 6371008.8;

type XY = [number, number];

/** A sharp corner's mitre reaches at most this many offsets out, then is cut short. */
const MITER_LIMIT = 2;

/** Unit right-hand normal of the travel direction from `a` to `b`; undefined for a point. */
function rightNormal(a: XY, b: XY): XY | undefined {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const length = Math.hypot(dx, dy);
  // Facing (dx, dy) with y north, the right-hand normal is (dy, −dx).
  return length > 1e-9 ? [dy / length, -dx / length] : undefined;
}

/**
 * Each point moved `offsetAt(i)` metres to the right of travel (negative:
 * left). A corner is mitred, so both segments meeting there keep the offset;
 * moving it along the averaged normal instead notches an inner corner, and the
 * notch folds the outline over itself.
 */
function offsetPoints(points: readonly XY[], offsetAt: (i: number) => number): XY[] {
  return points.map((p, i) => {
    const offset = offsetAt(i);
    if (offset === 0) return p;
    const before = i > 0 ? rightNormal(points[i - 1] as XY, p) : undefined;
    const after = i < points.length - 1 ? rightNormal(p, points[i + 1] as XY) : undefined;
    const a = before ?? after;
    const b = after ?? before;
    if (!a || !b) return p;
    const cos = a[0] * b[0] + a[1] * b[1];
    // The mitre m meets both offset segments: a·m = b·m = 1.
    let m: XY = cos > -1 + 1e-9 ? [(a[0] + b[0]) / (1 + cos), (a[1] + b[1]) / (1 + cos)] : a;
    const reach = Math.hypot(m[0], m[1]);
    if (reach > MITER_LIMIT) m = [(m[0] / reach) * MITER_LIMIT, (m[1] / reach) * MITER_LIMIT];
    return [p[0] + m[0] * offset, p[1] + m[1] * offset];
  });
}

/**
 * The moved points without those that step backwards against the source's
 * travel direction. Inside a corner tighter than the offset, a mitre lands
 * behind the point before it and the line doubles back on itself. The first
 * and last points always stay.
 */
function withoutReversals<T extends { p: XY }>(source: readonly XY[], moved: readonly T[]): T[] {
  const kept: T[] = [];
  let keptIndex = 0;
  moved.forEach((point, i) => {
    const previous = kept.at(-1);
    if (!previous || i === moved.length - 1) {
      kept.push(point);
      keptIndex = i;
      return;
    }
    const s0 = source[keptIndex] as XY;
    const s1 = source[i] as XY;
    const forward =
      (point.p[0] - previous.p[0]) * (s1[0] - s0[0]) +
      (point.p[1] - previous.p[1]) * (s1[1] - s0[1]);
    if (forward > 0) {
      kept.push(point);
      keptIndex = i;
    }
  });
  return kept;
}

/** Where segments ab and cd cross, or undefined when they do not. */
function crossing(a: XY, b: XY, c: XY, d: XY): XY | undefined {
  const aMinX = a[0] < b[0] ? a[0] : b[0];
  const aMaxX = a[0] > b[0] ? a[0] : b[0];
  const cMinX = c[0] < d[0] ? c[0] : d[0];
  const cMaxX = c[0] > d[0] ? c[0] : d[0];
  if (aMaxX < cMinX || cMaxX < aMinX) return undefined;
  const aMinY = a[1] < b[1] ? a[1] : b[1];
  const aMaxY = a[1] > b[1] ? a[1] : b[1];
  const cMinY = c[1] < d[1] ? c[1] : d[1];
  const cMaxY = c[1] > d[1] ? c[1] : d[1];
  if (aMaxY < cMinY || cMaxY < aMinY) return undefined;
  const rx = b[0] - a[0];
  const ry = b[1] - a[1];
  const sx = d[0] - c[0];
  const sy = d[1] - c[1];
  const denominator = rx * sy - ry * sx;
  if (Math.abs(denominator) < 1e-12) return undefined;
  const t = ((c[0] - a[0]) * sy - (c[1] - a[1]) * sx) / denominator;
  const u = ((c[0] - a[0]) * ry - (c[1] - a[1]) * rx) / denominator;
  return t > 0 && t < 1 && u > 0 && u < 1 ? [a[0] + rx * t, a[1] + ry * t] : undefined;
}

/**
 * The line with every loop shorter than `maxLoopMeters` cut out at the point
 * where it crosses itself. An offset line loops on the inside of a corner
 * tighter than its offset; MapLibre then fills the crossed outline across the
 * whole arrow. A longer loop is the road's own (a ramp), and stays.
 */
function cutShortLoops<T extends { p: XY }>(
  points: readonly T[],
  maxLoopMeters: number,
  at: (p: XY) => T,
): T[] {
  const out = [...points];
  for (let i = 0; i < out.length - 3; i++) {
    let loop = 0;
    let longest = i + 2;
    for (let j = i + 1; j < out.length - 1 && loop <= maxLoopMeters; j++) {
      loop += Math.hypot(
        (out[j] as T).p[0] - (out[j - 1] as T).p[0],
        (out[j] as T).p[1] - (out[j - 1] as T).p[1],
      );
      if (loop <= maxLoopMeters) longest = j + 1;
    }
    for (let j = Math.min(longest, out.length - 2); j > i + 1; j--) {
      const x = crossing(
        (out[i] as T).p,
        (out[i + 1] as T).p,
        (out[j] as T).p,
        (out[j + 1] as T).p,
      );
      if (x) {
        out.splice(i + 1, j - i, at(x));
        break;
      }
    }
  }
  return out;
}

/** The points without any closer than `gap` metres to the one kept before it; the last always stays. */
function withoutCrowding(points: readonly XY[], gap: number): XY[] {
  const last = points.at(-1);
  if (!last) return [];
  const kept: XY[] = [];
  for (const p of points.slice(0, -1)) {
    const previous = kept.at(-1);
    if (!previous || Math.hypot(p[0] - previous[0], p[1] - previous[1]) >= gap) kept.push(p);
  }
  while (kept.length > 1) {
    const previous = kept.at(-1) as XY;
    if (Math.hypot(last[0] - previous[0], last[1] - previous[1]) >= gap) break;
    kept.pop();
  }
  kept.push(last);
  return kept;
}

/**
 * Along the arrow, in widths: two points this far apart that come closer than
 * the arrow needs are a fold (a U-turn, a hairpin), and a loop shorter than
 * this in an edge of the outline is the inside of a corner, not the road's own.
 */
const FOLD_WINDOW_WIDTHS = 6.5;
/** Space kept between the parts of an arrow that a tight turn brings side by side. */
const FOLD_CLEARANCE_M = 0.2;
/** The arrow is never drawn narrower than this; a tighter turn has its legs spread instead. */
const MIN_RAISED_WIDTH_M = 1;

/** Cumulative length along local points. */
function lengthsAlong(points: readonly XY[]): number[] {
  const cum = [0];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1] as XY;
    const b = points[i] as XY;
    cum.push((cum[i - 1] as number) + Math.hypot(b[0] - a[0], b[1] - a[1]));
  }
  return cum;
}

/** The fold gap is sampled this often along the line, so it may read up to half this too wide. */
const FOLD_SAMPLE_M = 0.25;
/** Upper bound on step length per sample accounting for floating-point rounding. */
const FOLD_STEP_UPPER = FOLD_SAMPLE_M * (1 + 1e-12);

/**
 * How close the line comes to itself between points at least `minAlong`
 * metres apart along it: on a U-turn, how far apart its legs run.
 */
function foldGap(
  points: readonly XY[],
  minAlong: number,
  maxRelevant = Number.POSITIVE_INFINITY,
): number {
  const cum = lengthsAlong(points);
  const total = cum.at(-1) ?? 0;
  if (total < minAlong || points.length < 2) return Number.POSITIVE_INFINITY;
  const sampleCount = Math.floor(total / FOLD_SAMPLE_M) + 1;
  // Because FOLD_SAMPLE_M = 0.25 is an exact power of 2, sample m sits at
  // along = m * FOLD_SAMPLE_M, matching `along += FOLD_SAMPLE_M` bit-for-bit.
  let minStep = Math.max(1, Math.ceil(minAlong / FOLD_SAMPLE_M));
  while (minStep > 1 && (minStep - 1) * FOLD_SAMPLE_M >= minAlong) minStep--;
  while (minStep * FOLD_SAMPLE_M < minAlong) minStep++;
  if (minStep >= sampleCount) return Number.POSITIVE_INFINITY;

  const xs = new Float64Array(sampleCount);
  const ys = new Float64Array(sampleCount);
  let seg = 1;
  for (let s = 0; s < sampleCount; s++) {
    const along = s * FOLD_SAMPLE_M;
    while (seg < points.length - 1 && (cum[seg] as number) < along) seg++;
    const a = points[seg - 1] as XY;
    const b = points[seg] as XY;
    const segStart = cum[seg - 1] as number;
    const span = (cum[seg] as number) - segStart;
    const t = span > 0 ? Math.min(Math.max((along - segStart) / span, 0), 1) : 0;
    xs[s] = a[0] + (b[0] - a[0]) * t;
    ys[s] = a[1] + (b[1] - a[1]) * t;
  }

  let closest = Number.POSITIVE_INFINITY;
  let limit = maxRelevant;
  let limitSq = Number.isFinite(limit)
    ? limit * limit * (1 + 1e-12) + 1e-18
    : Number.POSITIVE_INFINITY;

  let m = 0;
  const maxM = sampleCount - minStep;
  while (m < maxM) {
    const mx = xs[m] as number;
    const my = ys[m] as number;
    let minDistForM = Number.POSITIVE_INFINITY;
    let n = m + minStep;
    while (n < sampleCount) {
      const dx = (xs[n] as number) - mx;
      const dy = (ys[n] as number) - my;
      const ax = dx < 0 ? -dx : dx;
      const ay = dy < 0 ? -dy : dy;
      const cheb = ax > ay ? ax : ay;
      if (cheb > limit) {
        const excess = cheb - limit;
        if (excess > 4 * FOLD_STEP_UPPER) {
          const innerStep = Math.floor((excess * 0.5) / FOLD_STEP_UPPER);
          const blockMin = cheb - (innerStep - 1) * FOLD_STEP_UPPER;
          if (blockMin < minDistForM) minDistForM = blockMin;
          n += innerStep;
        } else {
          if (cheb < minDistForM) minDistForM = cheb;
          n += 1;
        }
        continue;
      }
      minDistForM = 0;
      const d2 = dx * dx + dy * dy;
      if (d2 <= limitSq) {
        const d = Math.hypot(dx, dy);
        if (d < closest) {
          closest = d;
          if (closest < limit) {
            limit = closest;
            limitSq = limit * limit * (1 + 1e-12) + 1e-18;
          }
        }
      }
      n += 1;
    }
    if (minDistForM > limit + FOLD_SAMPLE_M) {
      const outerStep = Math.floor((minDistForM - limit - 1e-9) / FOLD_STEP_UPPER);
      m += outerStep > 1 ? outerStep : 1;
    } else {
      m += 1;
    }
  }
  return closest;
}

/**
 * The line's turns in degrees, positive to the right: their sum, and whether
 * it doubles straight back at a point, as a U-turn on one road does. Such a
 * reversal turns neither way.
 */
function turning(points: readonly XY[]): { total: number; reverses: boolean } {
  let total = 0;
  let reverses = false;
  let previous: number | undefined;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1] as XY;
    const b = points[i] as XY;
    // Bearing clockwise from north, with y north and x east.
    const heading = (Math.atan2(b[0] - a[0], b[1] - a[1]) * 180) / Math.PI;
    if (previous !== undefined) {
      const turn = ((((heading - previous) % 360) + 540) % 360) - 180;
      if (Math.abs(turn) > 179.9) reverses = true;
      else total += turn;
    }
    previous = heading;
  }
  return { total, reverses };
}

/** Whether any two segments of the closed ring cross. */
function ringCrossesItself(ring: readonly XY[]): boolean {
  const last = ring.length - 1;
  if (last < 3) return false;
  const segAx = new Float64Array(last);
  const segAy = new Float64Array(last);
  const segBx = new Float64Array(last);
  const segBy = new Float64Array(last);
  const minX = new Float64Array(last);
  const maxX = new Float64Array(last);
  const minY = new Float64Array(last);
  const maxY = new Float64Array(last);
  const order = new Int32Array(last);
  let validCount = 0;

  for (let i = 0; i < last; i++) {
    const a = ring[i];
    const b = ring[i + 1];
    if (!a || !b) continue;
    const ax = a[0];
    const ay = a[1];
    const bx = b[0];
    const by = b[1];
    if (Number.isNaN(ax) || Number.isNaN(ay) || Number.isNaN(bx) || Number.isNaN(by)) continue;
    segAx[i] = ax;
    segAy[i] = ay;
    segBx[i] = bx;
    segBy[i] = by;
    minX[i] = ax < bx ? ax : bx;
    maxX[i] = ax > bx ? ax : bx;
    minY[i] = ay < by ? ay : by;
    maxY[i] = ay > by ? ay : by;
    order[validCount++] = i;
  }
  if (validCount < 2) return false;

  for (let p = 1; p < validCount; p++) {
    const idx = order[p] as number;
    const key = minX[idx] as number;
    let q = p - 1;
    while (q >= 0 && (minX[order[q] as number] as number) > key) {
      order[q + 1] = order[q] as number;
      q--;
    }
    order[q + 1] = idx;
  }

  for (let p = 0; p < validCount; p++) {
    const i = order[p] as number;
    const iMaxX = maxX[i] as number;
    const iMinY = minY[i] as number;
    const iMaxY = maxY[i] as number;
    const ax = segAx[i] as number;
    const ay = segAy[i] as number;
    const bx = segBx[i] as number;
    const by = segBy[i] as number;
    const abx = bx - ax;
    const aby = by - ay;
    for (let q = p + 1; q < validCount; q++) {
      const j = order[q] as number;
      if ((minX[j] as number) > iMaxX) break;
      if ((maxY[j] as number) < iMinY || (minY[j] as number) > iMaxY) continue;
      const diff = i > j ? i - j : j - i;
      if (diff <= 1 || diff === last - 1) continue;
      const cx = segAx[j] as number;
      const cy = segAy[j] as number;
      const dx = segBx[j] as number;
      const dy = segBy[j] as number;
      const t1 = abx * (cy - ay) - aby * (cx - ax);
      const t2 = abx * (dy - ay) - aby * (dx - ax);
      if (t1 * t2 < 0) {
        const cdx = dx - cx;
        const cdy = dy - cy;
        const t3 = cdx * (ay - cy) - cdy * (ax - cx);
        const t4 = cdx * (by - cy) - cdy * (bx - cx);
        if (t3 * t4 < 0) return true;
      }
    }
  }
  return false;
}

/** Options for {@link raisedArrowPolygon}. */
export interface RaisedArrowOptions {
  /**
   * The side traffic keeps to, which decides the way a U-turn back along the
   * same road is drawn round. Right when unknown.
   */
  drivingSide?: "left" | "right";
}

/**
 * The arrow line as one closed outline on the ground, for the raised 3D arrow
 * (immersive navigation spec §9.3): a shaft `widthMeters` wide and, at the
 * tip, a head twice as wide and `headMeters` long. Empty when the line is too
 * short to carry a head.
 *
 * A turn tight enough to bring the head beside the shaft (a U-turn, a hairpin)
 * narrows the arrow until its parts clear each other. A U-turn back along the
 * same road leaves no room at any width, so its legs are drawn apart instead,
 * each on the right of its travel where traffic drives on the right, as the
 * car turns from one side of the road to the other. An outline that would
 * still cross itself, which MapLibre fills wrongly, comes back empty.
 */
export function raisedArrowPolygon(
  line: LngLat[],
  widthMeters = 2.4,
  headMeters = 5,
  options: RaisedArrowOptions = {},
): LngLat[] {
  const tip = line.at(-1);
  if (!tip || line.length < 2) return [];
  const cos = Math.cos((tip[1] * Math.PI) / 180);
  const k = (Math.PI / 180) * EARTH_RADIUS_M;
  const toLocal = ([lng, lat]: LngLat): LngLat => [(lng - tip[0]) * k * cos, (lat - tip[1]) * k];
  const toLngLat = ([x, y]: LngLat): LngLat => [tip[0] + x / (k * cos), tip[1] + y / k];
  // Points a hair apart give a segment whose direction is noise.
  const crowding = widthMeters / 4;
  let local = withoutCrowding(line.map(toLocal), crowding);
  // Side by side, a shaft and a head twice as wide need 1.5 widths between
  // their centre lines. Corners up to about 150° never bring points this far
  // apart along the line that close; sharper ones and U-turns do.
  const needed = (width: number) => 1.5 * width + FOLD_CLEARANCE_M;
  const neededWidth = needed(widthMeters);
  const fold = Math.max(
    foldGap(local, FOLD_WINDOW_WIDTHS * widthMeters, neededWidth + FOLD_SAMPLE_M / 2 + 1e-9) -
      FOLD_SAMPLE_M / 2,
    0,
  );
  let width = widthMeters;
  if (fold < neededWidth) {
    const fitting = (fold - FOLD_CLEARANCE_M) / 1.5;
    if (fitting >= MIN_RAISED_WIDTH_M) width = fitting;
    else {
      // Spread the legs to the outside of the turn: the right of travel for a
      // turn to the left. On one road the turn says nothing, the traffic side
      // does, and the legs lie on top of each other.
      const { total, reverses } = turning(local);
      const turnsLeft = reverses ? options.drivingSide !== "left" : total < 0;
      const half = (neededWidth - (reverses ? 0 : fold)) / 2;
      local = withoutCrowding(
        offsetPoints(local, () => (turnsLeft ? half : -half)),
        crowding,
      );
    }
  }
  const ring = arrowOutline(local, width, headMeters);
  return ring.length > 0 && !ringCrossesItself(ring) ? ring.map(toLngLat) : [];
}

/** The closed outline in local metres, the tip at the line's last point. */
function arrowOutline(local: XY[], widthMeters: number, headMeters: number): XY[] {
  const gap = widthMeters / 4;
  const tipPoint = local.at(-1);
  if (!tipPoint) return [];
  const cum = [0];
  for (let i = 1; i < local.length; i++) {
    const a = local[i - 1] as LngLat;
    const b = local[i] as LngLat;
    cum.push((cum[i - 1] as number) + Math.hypot(b[0] - a[0], b[1] - a[1]));
  }
  const total = cum[cum.length - 1] as number;
  if (total <= headMeters + 0.5) return [];

  // The shaft runs up to the base of the head.
  const baseAlong = total - headMeters;
  const shaft: LngLat[] = [];
  for (let i = 0; i < local.length; i++) {
    if ((cum[i] as number) < baseAlong) shaft.push(local[i] as LngLat);
    else {
      const a = local[i - 1] as LngLat;
      const b = local[i] as LngLat;
      const span = (cum[i] as number) - (cum[i - 1] as number);
      const t = span > 0 ? (baseAlong - (cum[i - 1] as number)) / span : 0;
      const base: LngLat = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      const previous = shaft.at(-1);
      if (
        shaft.length > 1 &&
        previous &&
        Math.hypot(base[0] - previous[0], base[1] - previous[1]) < gap
      ) {
        shaft.pop();
      }
      shaft.push(base);
      break;
    }
  }
  const base = shaft[shaft.length - 1] as LngLat;
  // The head points from its base to the tip, and the shaft's end is mitred
  // against that direction, so the shaft meets the head square.
  const n = rightNormal(base, tipPoint) ?? [0, 0];
  const half = widthMeters / 2;
  const withTip = [...shaft, tipPoint];
  const side = (offset: number) =>
    cutShortLoops(
      withoutReversals(
        shaft,
        offsetPoints(withTip, () => offset)
          .slice(0, -1)
          .map((p) => ({ p })),
      ),
      FOLD_WINDOW_WIDTHS * widthMeters,
      (p) => ({ p }),
    ).map(({ p }) => p);
  const left = side(-half);
  const right = side(half);
  const headLeft: LngLat = [base[0] - n[0] * widthMeters, base[1] - n[1] * widthMeters];
  const headRight: LngLat = [base[0] + n[0] * widthMeters, base[1] + n[1] * widthMeters];
  const ring = [...left, headLeft, tipPoint, headRight, ...right.reverse()];
  ring.push(ring[0] as LngLat);
  return ring;
}

/** The raised and flat arrow heads are this long. */
export const ARROW_HEAD_M = 5;

/**
 * Where the car and the arrow are back on the route line after a lane-guided
 * turn: at the base of the arrow head, so the head points along the route.
 */
export function laneRejoinAlong(maneuverAlong: number, mode: TravelMode): number {
  return maneuverAlong + Math.max(0, maneuverArrowSpans(mode).after - ARROW_HEAD_M);
}

/** A taper mark this close to an existing vertex reuses it. */
const MARK_EPSILON_M = 0.01;

/**
 * The arrow line moved sideways along the lane path (see `laneOffsetAt`), so
 * the arrow runs where the car is drawn and points into the same lane as the
 * lane highlight. `lineStartAlong` is the along-route distance of `line[0]`.
 */
export function laneShiftedArrowLine(
  line: LngLat[],
  lineStartAlong: number,
  shift: LanePath,
): LngLat[] {
  const tip = line.at(-1);
  if (!tip || line.length < 2 || shift.offsetMeters === 0) return line;
  const cos = Math.cos((tip[1] * Math.PI) / 180);
  const k = (Math.PI / 180) * EARTH_RADIUS_M;
  const toLocal = ([lng, lat]: LngLat): LngLat => [(lng - tip[0]) * k * cos, (lat - tip[1]) * k];
  const toLngLat = ([x, y]: LngLat): LngLat => [tip[0] + x / (k * cos), tip[1] + y / k];

  // Vertices with their along-route distance, plus vertices where the offset
  // starts or stops changing, so it bends exactly there.
  const marks = [
    shift.fromAlong,
    shift.fromAlong + Math.min(LANE_ENTRY_M, Math.max(shift.toAlong - shift.fromAlong, 0)),
    shift.toAlong,
    shift.rejoinAlong,
  ];
  const points: { p: LngLat; along: number; original?: LngLat }[] = [];
  let along = lineStartAlong;
  line.forEach((vertex, i) => {
    const p = toLocal(vertex);
    if (i > 0) {
      const prev = points[points.length - 1] as { p: LngLat; along: number };
      const length = Math.hypot(p[0] - prev.p[0], p[1] - prev.p[1]);
      const next = along + length;
      for (const mark of marks) {
        if (mark > along + MARK_EPSILON_M && mark < next - MARK_EPSILON_M) {
          const t = (mark - along) / length;
          points.push({
            p: [prev.p[0] + (p[0] - prev.p[0]) * t, prev.p[1] + (p[1] - prev.p[1]) * t],
            along: mark,
          });
        }
      }
      along = next;
    }
    points.push({ p, along, original: vertex });
  });
  points.sort((a, b) => a.along - b.along);

  const offsets = points.map(({ along: a }) => laneOffsetAt(a, shift));
  const source = points.map(({ p }) => p);
  const moved = offsetPoints(source, (i) => offsets[i] ?? 0).map((p, i) => {
    const { original } = points[i] as { original?: LngLat };
    return { p, original: offsets[i] === 0 ? original : undefined };
  });
  return cutShortLoops(withoutReversals(source, moved), 4 * Math.abs(shift.offsetMeters), (p) => ({
    p,
    original: undefined,
  })).map(({ p, original }) => original ?? toLngLat(p));
}
