import type { LngLat } from "../types/geometry";
import { haversineDistance } from "../utils/coordinates";
import { numberAt } from "../utils/numberAt";
import { bearingBetween } from "./bearing";
import { interpolateSegment } from "./interpolateSegment";

/**
 * Cumulative great-circle distance (metres) from the route start to each
 * vertex. `result[i]` is the arc-length up to `geometry[i]`; the last entry is
 * the total route length. Precompute once per route so {@link positionAt} can
 * resolve an arc-length to a point in O(log n).
 */
export function cumulativeDistances(geometry: LngLat[]): number[] {
  const n = geometry.length;
  if (n === 0) return [0];
  const cum = new Array<number>(n);
  cum[0] = 0;
  let total = 0;
  let previous = geometry[0];
  for (let i = 1; i < n; i++) {
    const vertex = geometry[i] as LngLat;
    if (previous) total += haversineDistance(previous, vertex);
    cum[i] = total;
    previous = vertex;
  }
  return cum;
}

/**
 * Arc-length at `index` of a {@link cumulativeDistances} result. Callers pass a
 * vertex of the same geometry; any other index reads as NaN (see {@link numberAt}).
 */
export function distanceAtVertex(cum: ArrayLike<number>, index: number): number {
  return numberAt(cum, index);
}

/**
 * Resolve an along-route distance (metres) to an interpolated position and the
 * travel bearing of the segment it falls on. `cum` must come from
 * {@link cumulativeDistances} for the same `geometry`. The distance is clamped
 * to the route, so values past the end return the final vertex.
 */
export function positionAt(
  geometry: LngLat[],
  cum: ArrayLike<number>,
  distanceMeters: number,
): { point: LngLat; bearing: number } {
  const n = geometry.length;
  const first = geometry[0];
  if (!first) return { point: [0, 0], bearing: 0 };
  if (n === 1) return { point: first, bearing: 0 };

  const total = distanceAtVertex(cum, n - 1);
  const d = Math.min(Math.max(distanceMeters, 0), total);

  // Largest i in [0, n-2] with cum[i] <= d: the segment containing d.
  let lo = 0;
  let hi = n - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (distanceAtVertex(cum, mid) <= d) lo = mid;
    else hi = mid - 1;
  }
  const i = lo;
  const from = geometry[i];
  const to = geometry[i + 1];
  if (!from || !to) return { point: first, bearing: 0 };
  const segLen = distanceAtVertex(cum, i + 1) - distanceAtVertex(cum, i);
  const t = segLen > 0 ? (d - distanceAtVertex(cum, i)) / segLen : 0;
  return {
    point: interpolateSegment(from, to, t),
    bearing: bearingBetween(from, to),
  };
}

export interface DeadReckonTarget {
  /** Arc-length of the most recent snapped fix, metres from the route start. */
  fixAlongMeters: number;
  /** Ground speed at that fix, m/s. Negative values are treated as 0. */
  speedMps: number;
  /** Seconds elapsed since that fix was taken. */
  ageSeconds: number;
}

export interface DeadReckonOptions {
  /** First-order filter time constant, seconds. Larger = smoother but laggier. */
  tauSeconds: number;
  /** Cap on how far ahead of a fix we dead-reckon, seconds: limits overshoot. */
  maxLeadSeconds: number;
  /** Total route length, metres; the result is clamped to [0, this]. */
  routeLengthMeters: number;
}

/** Moving at least this fast, the puck does not step back for a small correction. */
const SLOW_MIN_SPEED_MPS = 2;
/** Ahead by at most this many seconds of travel, the puck slows instead of stepping back. */
const SLOW_MAX_AHEAD_S = 3;
/** While ahead, the puck slows to this share of the travel speed, never less. */
const SLOW_MIN_SHARE = 0.4;
/** Ahead by this many seconds of travel, the puck would stop but for the floor above. */
const SLOW_STOP_AHEAD_S = 2;

/**
 * Advance a displayed along-route distance toward where the traveller actually
 * is, one animation frame at a time.
 *
 * GPS fixes arrive ~1 Hz, so a position drawn straight from each fix snaps once
 * per second. Instead we carry a `displayed` arc-length that eases toward a
 * *dead-reckoned* target: the last fix's arc-length plus speed × time-since-fix
 * (capped at `maxLeadSeconds`). The target itself creeps forward between fixes,
 * so the marker glides continuously; the ease is a frame-rate-independent
 * first-order (exponential) filter, so when the traveller slows the marker
 * gently catches down to the next (shorter-than-predicted) fix rather than
 * jumping backward.
 *
 * A fix that lands a little behind the marker while moving (one delivered late,
 * or after a noisy one ahead) would pull it back, and with fixes arriving
 * unevenly it bounces back and forth. Instead the marker drives on more slowly,
 * never below 40% of the speed, until the projection is level again; it neither
 * steps back nor stops while the traveller is moving. A gap of more than three
 * seconds of travel, or a stop, is still corrected by the ease.
 */
export function stepDeadReckon(
  displayedMeters: number,
  target: DeadReckonTarget,
  dtSeconds: number,
  opts: DeadReckonOptions,
): number {
  const speed = Math.max(target.speedMps, 0);
  const lead = Math.min(Math.max(target.ageSeconds, 0), opts.maxLeadSeconds);
  const projected = target.fixAlongMeters + speed * lead;
  const ahead = displayedMeters - projected;
  if (speed >= SLOW_MIN_SPEED_MPS && ahead > 0 && ahead <= speed * SLOW_MAX_AHEAD_S) {
    // Slower the further ahead, and only as fast as the projection still
    // moves: once the lead cap stops it, nothing would catch the marker up.
    const projectionSpeed = target.ageSeconds < opts.maxLeadSeconds ? speed : 0;
    const share = Math.max(SLOW_MIN_SHARE, 1 - ahead / (speed * SLOW_STOP_AHEAD_S));
    const next = displayedMeters + projectionSpeed * share * Math.max(dtSeconds, 0);
    return Math.min(Math.max(next, 0), opts.routeLengthMeters);
  }
  const tau = Math.max(opts.tauSeconds, 1e-3);
  const alpha = 1 - Math.exp(-Math.max(dtSeconds, 0) / tau);
  const next = displayedMeters + (projected - displayedMeters) * alpha;
  return Math.min(Math.max(next, 0), opts.routeLengthMeters);
}
