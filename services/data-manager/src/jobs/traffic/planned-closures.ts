import {
  canEvaluateSchedule,
  closesRoadForCars,
  effectInForceAt,
  effectStatusInForce,
  haversineDistance,
  isLocalAccessClosure,
  isRoutingRelevantBinding,
  itemAt,
  type LngLat,
  type RoadConditionEvent,
  type RoadConditionRightsPolicy,
} from "@openmapx/core";
import { type BoundCondition, conditionRoutingDecision } from "./conditions-to-edges.js";

/**
 * A point on a closed carriageway and the direction it is closed in, in
 * degrees clockwise from north. An engine that excludes the edge under the
 * point only for travel within a tolerance of `heading` closes that one
 * direction: the other direction of a two-way road keeps routing.
 */
export interface DirectedSample {
  lon: number;
  lat: number;
  heading: number;
}

/** One closure a trip at a given instant must route around, as directed samples along its spans. */
export interface PlannedClosure {
  /** `<recordId>#<effectId>`, as the conditions feed and receipts name it. */
  id: string;
  source: string;
  /** Open to residents and deliveries: an end of the route may still lie on it. */
  localAccess: boolean;
  /** When this answer lapses: the source's freshness or the effect's own deadline. */
  validUntil: string;
  /** In span order, each in its span's direction of travel. */
  samples: DirectedSample[];
  /** Evaluate this window at each actual crossing when a range was requested. */
  validity?: RoadConditionEvent["validity"];
}

export interface PlannedClosuresResult {
  closures: PlannedClosure[];
  incomplete?: boolean;
  /**
   * Closures in force at the travel instant, anywhere in the snapshot, whose
   * spans carry no geometry: no point can stand for them, so a route may cross
   * them. Not limited to the box, which needs that geometry to test.
   */
  unrepresentable: number;
}

/** Samples along a span sit at most this far apart, so a route entering mid-span still meets one. */
const SAMPLE_SPACING_M = 100;
/**
 * Samples keep this far from a span's ends: an end lies on a junction node,
 * where a point would snap to whichever edge leaves it, closed or not.
 */
const END_MARGIN_M = 15;

const TO_RAD = Math.PI / 180;
const BBOX_ROUNDING_MARGIN_DEG = 1e-6;
const MIN_NONZERO_COORD_DELTA_DEG = 1e-12;

/** Initial bearing from `a` to `b`, degrees clockwise from north in [0, 360). */
function bearing(a: LngLat, b: LngLat): number {
  const dLon = (b[0] - a[0]) * TO_RAD;
  const lat1 = a[1] * TO_RAD;
  const lat2 = b[1] * TO_RAD;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return (((Math.atan2(y, x) / TO_RAD) % 360) + 360) % 360;
}

function sampleSpanInto(geometry: readonly LngLat[], out: DirectedSample[]): void {
  const segCount = geometry.length - 1;
  if (segCount <= 0) return;
  const lengths = new Float64Array(segCount);
  let total = 0;
  let prev = itemAt(geometry, 0);
  for (let i = 1; i < geometry.length; i++) {
    const curr = itemAt(geometry, i);
    const d = haversineDistance(prev, curr);
    lengths[i - 1] = d;
    total += d;
    prev = curr;
  }
  if (!(total > 0)) return;
  const usable = total - 2 * END_MARGIN_M;
  const singleMid = usable <= 0;
  // `gaps` intervals of at most SAMPLE_SPACING_M between the two margins.
  const gaps = singleMid ? 0 : Math.ceil(usable / SAMPLE_SPACING_M);
  const sampleCount = singleMid || gaps === 0 ? 1 : gaps > 0 ? gaps + 1 : 0;
  if (sampleCount === 0) return;

  let segment = 0;
  let start = 0;
  let headingSegment = -1;
  let cachedHeading = 0;
  for (let k = 0; k < sampleCount; k++) {
    const offset = singleMid || gaps === 0 ? total / 2 : END_MARGIN_M + (k * usable) / gaps;
    // A positive total means at least one segment, and `segment` stays below its count.
    while (segment < segCount - 1 && start + (lengths[segment] ?? 0) < offset) {
      start += lengths[segment] ?? 0;
      segment++;
    }
    const len = lengths[segment] ?? 0;
    // A zero-length segment has no direction of its own; it never carries a sample.
    if (len === 0) continue;
    const a = itemAt(geometry, segment);
    const b = itemAt(geometry, segment + 1);
    if (segment !== headingSegment) {
      cachedHeading = (Math.round(bearing(a, b) * 10) / 10) % 360;
      headingSegment = segment;
    }
    const t = Math.min(1, Math.max(0, (offset - start) / len));
    out.push({
      lon: Math.round((a[0] + (b[0] - a[0]) * t) * 1e7) / 1e7,
      lat: Math.round((a[1] + (b[1] - a[1]) * t) * 1e7) / 1e7,
      heading: cachedHeading,
    });
  }
}

/**
 * Directed samples along one span's geometry, in travel direction: at most
 * the sample spacing apart, none within the end margin of either end. A span
 * too short for that margin gets one sample at its middle.
 */
export function sampleSpan(geometry: readonly LngLat[]): DirectedSample[] {
  const samples: DirectedSample[] = [];
  sampleSpanInto(geometry, samples);
  return samples;
}

/**
 * Returns true only when every span carries finite non-null geometry, at least
 * one span is guaranteed to have positive length (so the condition can never
 * increment `unrepresentable`), and the conservative bounding box of all
 * vertices is strictly disjoint from `bbox` with rounding margin (so no sample
 * can fall inside `bbox`).
 */
function canSkipOutsideBox(
  segments: BoundCondition["segments"],
  west: number,
  south: number,
  east: number,
  north: number,
): boolean {
  if (segments.length === 0) return false;
  let minLon = Number.POSITIVE_INFINITY;
  let maxLon = Number.NEGATIVE_INFINITY;
  let minLat = Number.POSITIVE_INFINITY;
  let maxLat = Number.NEGATIVE_INFINITY;
  let hasNonZeroSegment = false;

  for (let s = 0; s < segments.length; s++) {
    const geom = segments[s]?.geometry;
    if (!geom) return false;
    for (let i = 0; i < geom.length; i++) {
      const pt = geom[i];
      if (!pt) return false;
      const lon = pt[0];
      const lat = pt[1];
      if (
        !Number.isFinite(lon) ||
        !Number.isFinite(lat) ||
        Math.abs(lon) > 180 ||
        Math.abs(lat) > 90
      ) {
        return false;
      }
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
      if (i > 0) {
        const prev = geom[i - 1];
        if (!prev) return false;
        const dLon = Math.abs(lon - prev[0]);
        const dLat = Math.abs(lat - prev[1]);
        if (dLon > 170 || dLat > 170) return false;
        if (
          !hasNonZeroSegment &&
          (dLat > MIN_NONZERO_COORD_DELTA_DEG ||
            (dLon > MIN_NONZERO_COORD_DELTA_DEG &&
              Math.abs(lat) < 89.999 &&
              Math.abs(prev[1]) < 89.999))
        ) {
          hasNonZeroSegment = true;
        }
      }
    }
  }

  if (!hasNonZeroSegment) return false;
  return (
    maxLon + BBOX_ROUNDING_MARGIN_DEG < west ||
    minLon - BBOX_ROUNDING_MARGIN_DEG > east ||
    maxLat + BBOX_ROUNDING_MARGIN_DEG < south ||
    minLat - BBOX_ROUNDING_MARGIN_DEG > north
  );
}

/**
 * The bound closures a car trip at `travelAt` must route around, as seen at
 * the wall clock `evaluatedAt`: a routable binding from an origin that may
 * route, an effect that closes the road to every car, eligible by core's
 * routing decision for that travel instant and in force inside its own window
 * then (recurring periods included). Only closures with a sample inside
 * `bbox` ([west, south, east, north]) are returned.
 *
 * Unlike the live-traffic write, nothing here depends on the engine having
 * applied the closure: the caller excludes the samples per request and checks
 * the returned route against them.
 */
export function plannedClosures(
  conditions: readonly BoundCondition[],
  options: {
    bbox: readonly [number, number, number, number];
    travelAt: number;
    travelThrough?: number;
    evaluatedAt: number;
    disallowedSources?: ReadonlySet<string>;
    rightsPolicy?: RoadConditionRightsPolicy;
  },
): PlannedClosuresResult {
  const closures: PlannedClosure[] = [];
  let unrepresentable = 0;
  let incomplete = false;
  const [west, south, east, north] = options.bbox;
  const bboxValid =
    Number.isFinite(west) &&
    Number.isFinite(south) &&
    Number.isFinite(east) &&
    Number.isFinite(north) &&
    west <= east &&
    south <= north;
  const now = new Date(options.evaluatedAt);
  const at = new Date(options.travelAt);
  const routingOptions = {
    evaluatedAt: options.evaluatedAt,
    travelAt: options.travelAt,
    disallowedSources: options.disallowedSources,
    ...(options.rightsPolicy ? { rightsPolicy: options.rightsPolicy } : {}),
  };

  for (let i = 0; i < conditions.length; i++) {
    const condition = conditions[i];
    if (!condition) continue;
    if (!isRoutingRelevantBinding(condition.bindingStatus)) continue;
    if (!closesRoadForCars(condition.effect)) continue;
    // A range only needs schedules on roads near the trip. The instant query
    // also surfaces invalid timezones before pruning scheduled rows.
    const validity = condition.effect.validity ?? condition.planningValidity;
    const scheduled = validity?.periods?.length || validity?.exceptions?.length;
    if (
      (!scheduled || options.travelThrough !== undefined) &&
      bboxValid &&
      canSkipOutsideBox(condition.segments, west, south, east, north)
    )
      continue;
    const e = condition.routingEvidence;
    const situation = {
      validity: condition.planningValidity ?? {
        status: "active" as const,
        ...(e.valid_from ? { start: e.valid_from } : {}),
        ...(e.valid_to ? { end: e.valid_to } : {}),
      },
    };
    // Check rights, lifecycle, source freshness and graph evidence once.
    // The sample's time is known only to the routing consumer. Intersect
    // both sets of absolute bounds and leave recurring periods intact.
    const window = validity ?? situation.validity;
    const start = Math.max(
      ...[window.start, e.valid_from].map((v) => (v ? Date.parse(v) : -Infinity)),
    );
    const end = Math.min(...[window.end, e.valid_to].map((v) => (v ? Date.parse(v) : Infinity)));
    const first = Math.max(options.travelAt, start);
    if (!(first < end && first <= (options.travelThrough ?? options.travelAt))) continue;
    const decision = conditionRoutingDecision(condition, { ...routingOptions, travelAt: first });
    if (!decision.eligible || decision.validUntil === null) {
      if (decision.reasons.includes("unsupported_schedule")) incomplete = true;
      continue;
    }
    if (
      options.travelThrough !== undefined &&
      scheduled &&
      [...(validity?.periods ?? []), ...(validity?.exceptions ?? [])].some(
        (rule) => !canEvaluateSchedule(rule, new Date(options.travelThrough ?? options.travelAt)),
      )
    ) {
      incomplete = true;
      continue;
    }
    if (options.travelThrough === undefined) {
      if (!effectInForceAt(situation, condition.effect, at, now)) continue;
    } else if (!effectStatusInForce(situation, condition.effect, now)) continue;
    if (
      options.travelThrough === undefined &&
      scheduled &&
      bboxValid &&
      canSkipOutsideBox(condition.segments, west, south, east, north)
    )
      continue;
    let missingGeometry = false;
    for (let s = 0; s < condition.segments.length; s++) {
      if (!condition.segments[s]?.geometry) {
        missingGeometry = true;
        break;
      }
    }
    if (missingGeometry) {
      unrepresentable++;
      continue;
    }
    const samples: DirectedSample[] = [];
    for (let s = 0; s < condition.segments.length; s++) {
      const geometry = condition.segments[s]?.geometry;
      if (geometry) sampleSpanInto(geometry, samples);
    }
    if (samples.length === 0) {
      unrepresentable++;
      continue;
    }
    let anyInBox = false;
    for (let s = 0; s < samples.length; s++) {
      const sample = samples[s];
      if (
        sample &&
        sample.lon >= west &&
        sample.lon <= east &&
        sample.lat >= south &&
        sample.lat <= north
      ) {
        anyInBox = true;
        break;
      }
    }
    if (!anyInBox) continue;
    closures.push({
      id: condition.id,
      source: condition.source,
      localAccess: isLocalAccessClosure(condition.effect),
      // An announced start may need fresh confirmation of implementation.
      validUntil:
        start > options.evaluatedAt && start < Date.parse(decision.validUntil)
          ? new Date(start).toISOString()
          : decision.validUntil,
      ...(options.travelThrough !== undefined
        ? {
            validity: {
              ...window,
              ...(Number.isFinite(start) ? { start: new Date(start).toISOString() } : {}),
              ...(Number.isFinite(end) ? { end: new Date(end).toISOString() } : {}),
            },
          }
        : {}),
      samples,
    });
  }
  return { closures, unrepresentable, ...(incomplete ? { incomplete } : {}) };
}
