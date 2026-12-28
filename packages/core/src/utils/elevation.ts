import {
  type ContributingRecord,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import type { ElevationPoint, ElevationProfile, ElevationStats } from "../types/elevation";
import type { LngLat } from "../types/geometry";
import { haversineDistance } from "./coordinates";

/** Cumulative distance from the start of the geometry to each of its vertices. */
function cumulativeGeometryDistances(geometry: LngLat[]): number[] {
  const distances = [0];
  let total = 0;
  let previous = geometry[0];
  for (const vertex of geometry.slice(1)) {
    if (previous) total += haversineDistance(previous, vertex);
    distances.push(total);
    previous = vertex;
  }
  return distances;
}

/**
 * Build an ElevationProfile from inline Valhalla elevation data.
 * Elevation values are sampled at regular intervals along the route geometry.
 * Without a geometry there is no coordinate to place a sample at, so the
 * profile is empty.
 */
export function buildElevationProfile(
  geometry: LngLat[],
  elevation: number[],
  interval: number,
  provenance?: ContributingRecord & { contributorCoverage?: "partial" },
): ElevationProfile {
  // Compute cumulative distances along the geometry
  const geoDist = cumulativeGeometryDistances(geometry);
  const totalGeoDist = geoDist.at(-1) ?? 0;

  // Map each elevation sample (at regular intervals) to a coordinate on the geometry
  const points: ElevationPoint[] = [];
  for (const [i, sample] of elevation.entries()) {
    const dist = i * interval;
    const lngLat = interpolateAlongGeometry(geometry, geoDist, Math.min(dist, totalGeoDist));
    if (lngLat) points.push({ distance: dist, elevation: sample, lngLat });
  }

  return {
    points,
    stats: computeElevationStats(points),
    ...(provenance
      ? {
          contributors: snapshotContributors(provenance.contributors ?? []),
          ...(provenance.contributorCoverage
            ? { contributorCoverage: provenance.contributorCoverage }
            : {}),
        }
      : {}),
  };
}

/**
 * Build an ElevationProfile from /height API response data.
 * Points already have cumulative distance; we just need to map coordinates.
 */
export function buildElevationProfileFromApi(
  geometry: LngLat[],
  apiPoints: Array<{ distance: number; elevation: number }>,
  provenance?: ContributingRecord & { contributorCoverage?: "partial" },
): ElevationProfile {
  const geoDist = cumulativeGeometryDistances(geometry);
  const totalGeoDist = geoDist.at(-1) ?? 0;

  const points: ElevationPoint[] = apiPoints.flatMap(({ distance, elevation }) => {
    const lngLat = interpolateAlongGeometry(geometry, geoDist, Math.min(distance, totalGeoDist));
    return lngLat ? [{ distance, elevation, lngLat }] : [];
  });

  return {
    points,
    stats: computeElevationStats(points),
    ...(provenance
      ? {
          contributors: snapshotContributors(provenance.contributors ?? []),
          ...(provenance.contributorCoverage
            ? { contributorCoverage: provenance.contributorCoverage }
            : {}),
        }
      : {}),
  };
}

/**
 * The elevation at every vertex of a geometry, read from its regular samples.
 * They are spread from the start to the end rather than placed by their
 * interval: engines measure the route a little differently, and a route with
 * stops repeats the sample where two legs meet.
 */
export function elevationAtVertices(geometry: LngLat[], elevation: number[]): number[] {
  const last = elevation.at(-1);
  if (last === undefined) return [];
  const distances = cumulativeGeometryDistances(geometry);
  const total = distances.at(-1) ?? 0;
  return distances.map((distance) => {
    const position = total > 0 ? (distance / total) * (elevation.length - 1) : 0;
    const index = Math.floor(position);
    const before = elevation[index] ?? last;
    const after = elevation[index + 1] ?? last;
    return before + (after - before) * (position - index);
  });
}

/** Heights of a track are averaged over this many metres, the spacing of a route's profile. */
const TRACK_INTERVAL_M = 30;

/**
 * The length of a track and its profile from the heights in its coordinates,
 * which is null without any. A recording's heights swing by metres between two
 * samples, which would add up to climbs nobody made, so they are averaged. The
 * way between two lines is not part of the track. `reversed` gives the same
 * heights from its end to its start.
 */
export function measureTrack(
  lines: readonly GeoJSON.Position[][],
  reversed = false,
): { distance: number; profile: ElevationProfile | null } {
  let distance = 0;
  let profiles: ElevationPoint[][] = [];
  for (const line of lines) {
    const geometry = line.map(([lng = 0, lat = 0]): LngLat => [lng, lat]);
    const distances = cumulativeGeometryDistances(geometry);
    const samples = geometry.flatMap((lngLat, i) => {
      const elevation = line[i]?.[2];
      return elevation === undefined
        ? []
        : [{ distance: distance + (distances[i] ?? 0), elevation, lngLat }];
    });
    profiles.push(averageHeights(samples));
    distance += distances.at(-1) ?? 0;
  }
  if (reversed) {
    const mirrored = (point: ElevationPoint) => ({ ...point, distance: distance - point.distance });
    profiles = profiles.map((line) => line.map(mirrored).reverse()).reverse();
  }
  const points = profiles.flat();
  // Some programs write one height, mostly 0, for every point.
  const hasHeights = points.some((point) => point.elevation !== points[0]?.elevation);
  return { distance, profile: hasHeights ? { points, stats: statsOfLines(profiles) } : null };
}

/**
 * One point per 30 m with the average height of its stretch and the ones next
 * to it. The corners of a planned track are further apart and keep their heights.
 */
function averageHeights(samples: ElevationPoint[]): ElevationPoint[] {
  const stretches = new Map<number, { first: ElevationPoint; heights: number[] }>();
  for (const sample of samples) {
    const key = Math.floor(sample.distance / TRACK_INTERVAL_M);
    const stretch = stretches.get(key) ?? { first: sample, heights: [] };
    stretch.heights.push(sample.elevation);
    stretches.set(key, stretch);
  }
  return [...stretches].map(([key, { first }]) => {
    const near = [key - 1, key, key + 1].flatMap((k) => stretches.get(k)?.heights ?? []);
    return { ...first, elevation: near.reduce((sum, height) => sum + height, 0) / near.length };
  });
}

/** Interpolate a point along a geometry at a given cumulative distance; none for an empty geometry. */
function interpolateAlongGeometry(
  geometry: LngLat[],
  cumulativeDist: number[],
  targetDist: number,
): LngLat | undefined {
  const first = geometry[0];
  const last = geometry.at(-1);
  if (!first || !last) return undefined;
  if (targetDist <= 0) return first;
  if (targetDist >= (cumulativeDist.at(-1) ?? 0)) return last;

  // Binary search for the segment containing targetDist
  let lo = 0;
  let hi = cumulativeDist.length - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    const midDist = cumulativeDist[mid];
    if (midDist !== undefined && midDist <= targetDist) lo = mid;
    else hi = mid;
  }

  const from = geometry[lo];
  const to = geometry[hi];
  const fromDist = cumulativeDist[lo];
  const toDist = cumulativeDist[hi];
  // One distance per vertex, so both ends of the found segment exist.
  if (!from || !to || fromDist === undefined || toDist === undefined) return last;
  const segLen = toDist - fromDist;
  const t = segLen > 0 ? (targetDist - fromDist) / segLen : 0;
  const [lng0, lat0] = from;
  const [lng1, lat1] = to;

  return [lng0 + (lng1 - lng0) * t, lat0 + (lat1 - lat0) * t];
}

/** Compute elevation statistics from an array of ElevationPoints. */
export function computeElevationStats(points: ElevationPoint[]): ElevationStats {
  // Apply light smoothing to reduce DEM noise before computing grades
  const smoothed = smoothElevations(
    points.map((p) => p.elevation),
    3,
  );
  return statsOfLines([
    points.map((point, i) => ({ ...point, elevation: smoothed[i] ?? point.elevation })),
  ]);
}

/** The statistics of a way in one or several lines, without the steps from one line to the next. */
function statsOfLines(lines: ElevationPoint[][]): ElevationStats {
  const first = lines.flat()[0];
  if (!first) {
    return {
      totalAscent: 0,
      totalDescent: 0,
      maxElevation: 0,
      minElevation: 0,
      averageGrade: 0,
      maxGrade: 0,
    };
  }

  let totalAscent = 0;
  let totalDescent = 0;
  let maxElevation = first.elevation;
  let minElevation = first.elevation;
  let maxGrade = 0;
  let totalDist = 0;

  for (const line of lines) {
    let previous = line[0];
    for (const sample of line) {
      if (sample.elevation > maxElevation) maxElevation = sample.elevation;
      if (sample.elevation < minElevation) minElevation = sample.elevation;
      if (!previous) continue;

      const diff = sample.elevation - previous.elevation;
      if (diff > 0) totalAscent += diff;
      else totalDescent += Math.abs(diff);

      const segDist = sample.distance - previous.distance;
      totalDist += segDist;
      if (segDist > 0) {
        const grade = Math.abs(diff / segDist) * 100;
        if (grade > maxGrade) maxGrade = grade;
      }
      previous = sample;
    }
  }

  const averageGrade = totalDist > 0 ? (totalAscent / totalDist) * 100 : 0;

  return {
    totalAscent: Math.round(totalAscent),
    totalDescent: Math.round(totalDescent),
    maxElevation: Math.round(maxElevation),
    minElevation: Math.round(minElevation),
    averageGrade: Math.round(averageGrade * 10) / 10,
    maxGrade: Math.round(maxGrade * 10) / 10,
  };
}

/** Simple moving average smoothing to reduce DEM noise. */
function smoothElevations(elevations: number[], windowSize: number): number[] {
  if (elevations.length <= windowSize) return elevations;
  const half = Math.floor(windowSize / 2);
  return elevations.map((_, i) => {
    const start = Math.max(0, i - half);
    const end = Math.min(elevations.length - 1, i + half);
    let sum = 0;
    for (const value of elevations.slice(start, end + 1)) sum += value;
    return sum / (end - start + 1);
  });
}

/** Compute per-segment grades (%) from elevation points. */
export function computeGrades(points: ElevationPoint[]): number[] {
  const grades: number[] = [0]; // first point has no preceding segment
  let previous = points[0];
  for (const point of points.slice(1)) {
    const dist = previous ? point.distance - previous.distance : 0;
    if (previous && dist > 0) {
      grades.push(((point.elevation - previous.elevation) / dist) * 100);
    } else {
      grades.push(0);
    }
    previous = point;
  }
  return grades;
}

/**
 * Largest-Triangle-Three-Buckets (LTTB) downsampling.
 * Preserves visual peaks/valleys while reducing point count for chart rendering.
 */
export function downsampleLTTB(points: ElevationPoint[], targetCount: number): ElevationPoint[] {
  if (points.length <= targetCount) return points;
  const first = points[0];
  const last = points.at(-1);
  if (!first || !last) return points;
  if (targetCount < 3) return [first, last];

  const sampled: ElevationPoint[] = [first];
  const bucketSize = (points.length - 2) / (targetCount - 2);

  let previous = first;
  for (let i = 0; i < targetCount - 2; i++) {
    const bucketStart = Math.floor(i * bucketSize) + 1;
    const bucketEnd = Math.floor((i + 1) * bucketSize) + 1;

    // Average of the next bucket for the reference point; the last one holds only the last point.
    const nextBucket = points.slice(bucketEnd, Math.floor((i + 2) * bucketSize) + 1);
    let avgX = 0;
    let avgY = 0;
    for (const point of nextBucket) {
      avgX += point.distance;
      avgY += point.elevation;
    }
    avgX /= nextBucket.length;
    avgY /= nextBucket.length;

    // Find point in current bucket with max triangle area
    let maxArea = -1;
    let chosen = points[bucketStart];
    const px = previous.distance;
    const py = previous.elevation;

    for (const point of points.slice(bucketStart, bucketEnd)) {
      const area = Math.abs(
        (px - avgX) * (point.elevation - py) - (px - point.distance) * (avgY - py),
      );
      if (area > maxArea) {
        maxArea = area;
        chosen = point;
      }
    }

    if (chosen) {
      sampled.push(chosen);
      previous = chosen;
    }
  }

  sampled.push(last);
  return sampled;
}
