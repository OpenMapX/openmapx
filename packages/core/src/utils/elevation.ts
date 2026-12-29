import {
  type ContributingRecord,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import type { ElevationPoint, ElevationProfile, ElevationStats } from "../types/elevation";
import type { LngLat } from "../types/geometry";
import { haversineDistance } from "./coordinates";

/** Cumulative distance from the start of the geometry to each of its vertices. */
function cumulativeGeometryDistances(geometry: LngLat[]): number[] {
  const len = geometry.length;
  if (len === 0) return [0];
  const distances = new Array<number>(len);
  distances[0] = 0;
  let total = 0;
  let previous = geometry[0];
  for (let i = 1; i < len; i++) {
    const vertex = geometry[i];
    if (previous && vertex) total += haversineDistance(previous, vertex);
    distances[i] = total;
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
  const first = geometry[0];
  const last = geometry.at(-1);
  const points: ElevationPoint[] = [];

  if (first && last && elevation.length > 0) {
    // Compute cumulative distances along the geometry
    const geoDist = cumulativeGeometryDistances(geometry);
    const lastIdx = geoDist.length - 1;
    const totalGeoDist = geoDist[lastIdx] ?? 0;

    // Map each elevation sample (at regular intervals) to a coordinate on the geometry
    let cursor = 0;
    let prevTarget = -Infinity;
    for (let i = 0; i < elevation.length; i++) {
      const sample = elevation[i];
      if (sample === undefined) continue;
      const dist = i * interval;
      const target = Math.min(dist, totalGeoDist);
      let lngLat: LngLat;
      if (target <= 0) {
        lngLat = first;
      } else if (target >= totalGeoDist) {
        lngLat = last;
      } else {
        let lo: number;
        if (target >= prevTarget) {
          while (cursor + 1 < lastIdx && (geoDist[cursor + 1] ?? 0) <= target) {
            cursor++;
          }
          lo = cursor;
        } else {
          lo = findSegmentIndex(geoDist, target);
          cursor = lo;
        }
        prevTarget = target;
        lngLat = interpolateSegment(geometry, geoDist, lo, target, last);
      }
      points.push({ distance: dist, elevation: sample, lngLat });
    }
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
  const first = geometry[0];
  const last = geometry.at(-1);
  const points: ElevationPoint[] = [];

  if (first && last && apiPoints.length > 0) {
    const geoDist = cumulativeGeometryDistances(geometry);
    const lastIdx = geoDist.length - 1;
    const totalGeoDist = geoDist[lastIdx] ?? 0;

    let cursor = 0;
    let prevTarget = -Infinity;
    let monotonic = true;
    for (let i = 0; i < apiPoints.length; i++) {
      const entry = apiPoints[i];
      if (!entry) continue;
      const { distance, elevation } = entry;
      const target = Math.min(distance, totalGeoDist);
      let lngLat: LngLat;
      if (target <= 0) {
        lngLat = first;
      } else if (target >= totalGeoDist) {
        lngLat = last;
      } else {
        let lo: number;
        if (monotonic && target >= prevTarget) {
          while (cursor + 1 < lastIdx && (geoDist[cursor + 1] ?? 0) <= target) {
            cursor++;
          }
          lo = cursor;
        } else {
          monotonic = false;
          lo = findSegmentIndex(geoDist, target);
        }
        prevTarget = target;
        lngLat = interpolateSegment(geometry, geoDist, lo, target, last);
      }
      points.push({ distance, elevation, lngLat });
    }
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
  const maxIndex = elevation.length - 1;
  const result = new Array<number>(distances.length);
  for (let i = 0; i < distances.length; i++) {
    const distance = distances[i] ?? 0;
    const position = total > 0 ? (distance / total) * maxIndex : 0;
    const index = Math.floor(position);
    const before = elevation[index] ?? last;
    const after = elevation[index + 1] ?? last;
    result[i] = before + (after - before) * (position - index);
  }
  return result;
}

/** Heights of a track are averaged over this many metres, the spacing of a route's profile. */
const TRACK_INTERVAL_M = 30;

interface HeightStretch {
  first: ElevationPoint;
  start: number;
  end: number;
}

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
  const profiles: ElevationPoint[][] = [];
  let totalPoints = 0;
  for (let l = 0; l < lines.length; l++) {
    const line = lines[l];
    if (!line || line.length === 0) {
      profiles.push([]);
      continue;
    }
    const stretches = new Map<number, HeightStretch>();
    const lineHeights: number[] = [];
    let lastKey = Number.NaN;
    let lastStretch: HeightStretch | undefined;
    let lineDist = 0;
    const firstPos = line[0];
    let prevLng = firstPos?.[0] ?? 0;
    let prevLat = firstPos?.[1] ?? 0;
    const prevPair: LngLat = [prevLng, prevLat];
    const currPair: LngLat = [prevLng, prevLat];

    for (let i = 0; i < line.length; i++) {
      const pos = line[i];
      const lng = pos?.[0] ?? 0;
      const lat = pos?.[1] ?? 0;
      if (i > 0) {
        prevPair[0] = prevLng;
        prevPair[1] = prevLat;
        currPair[0] = lng;
        currPair[1] = lat;
        lineDist += haversineDistance(prevPair, currPair);
        prevLng = lng;
        prevLat = lat;
      }
      const elevation = pos?.[2];
      if (elevation !== undefined) {
        const sampleDistance = distance + lineDist;
        const key = Math.floor(sampleDistance / TRACK_INTERVAL_M);
        const heightIndex = lineHeights.length;
        lineHeights.push(elevation);
        if (lastStretch !== undefined && Object.is(key, lastKey)) {
          lastStretch.end = heightIndex + 1;
        } else {
          const stretch: HeightStretch = {
            first: { distance: sampleDistance, elevation, lngLat: [lng, lat] },
            start: heightIndex,
            end: heightIndex + 1,
          };
          stretches.set(key, stretch);
          lastKey = key;
          lastStretch = stretch;
        }
      }
    }

    const averaged = averageHeights(stretches, lineHeights);
    profiles.push(averaged);
    totalPoints += averaged.length;
    distance += lineDist;
  }

  if (reversed) {
    for (let i = 0; i < profiles.length; i++) {
      const linePoints = profiles[i];
      if (!linePoints) continue;
      for (let j = 0; j < linePoints.length; j++) {
        const pt = linePoints[j];
        if (pt) pt.distance = distance - pt.distance;
      }
      linePoints.reverse();
    }
    profiles.reverse();
  }

  let points: ElevationPoint[];
  if (profiles.length === 1) {
    points = profiles[0] ?? [];
  } else {
    points = new Array<ElevationPoint>(totalPoints);
    let offset = 0;
    for (let i = 0; i < profiles.length; i++) {
      const linePoints = profiles[i];
      if (!linePoints) continue;
      for (let j = 0; j < linePoints.length; j++) {
        const pt = linePoints[j];
        if (pt) points[offset++] = pt;
      }
    }
  }
  // Some programs write one height, mostly 0, for every point.
  const firstElevation = points[0]?.elevation;
  let hasHeights = false;
  for (let i = 1; i < points.length; i++) {
    if (points[i]?.elevation !== firstElevation) {
      hasHeights = true;
      break;
    }
  }
  return { distance, profile: hasHeights ? { points, stats: statsOfLines(profiles) } : null };
}

/**
 * One point per 30 m with the average height of its stretch and the ones next
 * to it. The corners of a planned track are further apart and keep their heights.
 */
function averageHeights(
  stretches: Map<number, HeightStretch>,
  lineHeights: readonly number[],
): ElevationPoint[] {
  const result: ElevationPoint[] = [];
  for (const [key, { first, start, end }] of stretches) {
    const prev = stretches.get(key - 1);
    const next = stretches.get(key + 1);
    let totalSum = 0;
    let totalCount = 0;
    if (prev) {
      for (let i = prev.start; i < prev.end; i++) {
        totalSum += lineHeights[i] ?? 0;
      }
      totalCount += prev.end - prev.start;
    }
    for (let i = start; i < end; i++) {
      totalSum += lineHeights[i] ?? 0;
    }
    totalCount += end - start;
    if (next) {
      for (let i = next.start; i < next.end; i++) {
        totalSum += lineHeights[i] ?? 0;
      }
      totalCount += next.end - next.start;
    }
    result.push({
      distance: first.distance,
      elevation: totalSum / totalCount,
      lngLat: first.lngLat,
    });
  }
  return result;
}

/** Binary search for the segment index `lo` where `cumulativeDist[lo] <= targetDist < cumulativeDist[lo + 1]`. */
function findSegmentIndex(cumulativeDist: number[], targetDist: number): number {
  let lo = 0;
  let hi = cumulativeDist.length - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    const midDist = cumulativeDist[mid];
    if (midDist !== undefined && midDist <= targetDist) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** Interpolate along segment `[lo, lo + 1]` at `targetDist`. */
function interpolateSegment(
  geometry: LngLat[],
  cumulativeDist: number[],
  lo: number,
  targetDist: number,
  fallback: LngLat,
): LngLat {
  const from = geometry[lo];
  const to = geometry[lo + 1];
  const fromDist = cumulativeDist[lo];
  const toDist = cumulativeDist[lo + 1];
  // One distance per vertex, so both ends of the found segment exist.
  if (!from || !to || fromDist === undefined || toDist === undefined) return fallback;
  const segLen = toDist - fromDist;
  const t = segLen > 0 ? (targetDist - fromDist) / segLen : 0;
  return [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t];
}

/** Compute elevation statistics from an array of ElevationPoints. */
export function computeElevationStats(points: ElevationPoint[]): ElevationStats {
  const len = points.length;
  const first = points[0];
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

  // Apply light 3-point moving-average smoothing when length > 3 (scalar window, no clones).
  const smooth = len > 3;
  const second = points[1];
  const firstElev = smooth && second ? (first.elevation + second.elevation) / 2 : first.elevation;

  let totalAscent = 0;
  let totalDescent = 0;
  let maxElevation = firstElev;
  let minElevation = firstElev;
  let maxGrade = 0;
  let totalDist = 0;
  let prevElev = firstElev;
  let prevDist = first.distance;

  for (let i = 1; i < len; i++) {
    const curr = points[i];
    if (!curr) continue;
    let elev: number;
    if (!smooth) {
      elev = curr.elevation;
    } else if (i === len - 1) {
      const prevPoint = points[i - 1];
      elev = prevPoint ? (prevPoint.elevation + curr.elevation) / 2 : curr.elevation;
    } else {
      const prevPoint = points[i - 1];
      const nextPoint = points[i + 1];
      elev =
        prevPoint && nextPoint
          ? (prevPoint.elevation + curr.elevation + nextPoint.elevation) / 3
          : curr.elevation;
    }

    if (elev > maxElevation) maxElevation = elev;
    if (elev < minElevation) minElevation = elev;

    const diff = elev - prevElev;
    if (diff > 0) totalAscent += diff;
    else totalDescent += Math.abs(diff);

    const segDist = curr.distance - prevDist;
    totalDist += segDist;
    if (segDist > 0) {
      const grade = Math.abs(diff / segDist) * 100;
      if (grade > maxGrade) maxGrade = grade;
    }
    prevElev = elev;
    prevDist = curr.distance;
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

/** The statistics of a way in one or several lines, without the steps from one line to the next. */
function statsOfLines(lines: ElevationPoint[][]): ElevationStats {
  let first: ElevationPoint | undefined;
  for (let i = 0; i < lines.length; i++) {
    const candidate = lines[i]?.[0];
    if (candidate) {
      first = candidate;
      break;
    }
  }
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

  for (let l = 0; l < lines.length; l++) {
    const line = lines[l];
    if (!line || line.length === 0) continue;
    let previous = line[0];
    if (!previous) continue;
    if (previous.elevation > maxElevation) maxElevation = previous.elevation;
    if (previous.elevation < minElevation) minElevation = previous.elevation;

    for (let i = 1; i < line.length; i++) {
      const sample = line[i];
      if (!sample) continue;
      if (sample.elevation > maxElevation) maxElevation = sample.elevation;
      if (sample.elevation < minElevation) minElevation = sample.elevation;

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

/** Compute per-segment grades (%) from elevation points. */
export function computeGrades(points: ElevationPoint[]): number[] {
  const len = points.length;
  if (len === 0) return [0];
  const grades = new Array<number>(len);
  grades[0] = 0; // first point has no preceding segment
  let previous = points[0];
  for (let i = 1; i < len; i++) {
    const point = points[i];
    const dist = previous && point ? point.distance - previous.distance : 0;
    if (previous && point && dist > 0) {
      grades[i] = ((point.elevation - previous.elevation) / dist) * 100;
    } else {
      grades[i] = 0;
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
  const len = points.length;
  if (len <= targetCount) return points;
  const first = points[0];
  const last = points.at(-1);
  if (!first || !last) return points;
  if (targetCount < 3) return [first, last];

  const sampled: ElevationPoint[] = [first];
  const bucketSize = (len - 2) / (targetCount - 2);

  let previous = first;
  for (let i = 0; i < targetCount - 2; i++) {
    const bucketStart = Math.floor(i * bucketSize) + 1;
    const bucketEnd = Math.floor((i + 1) * bucketSize) + 1;

    // Average of the next bucket for the reference point; the last one holds only the last point.
    const nextEnd = Math.min(Math.floor((i + 2) * bucketSize) + 1, len);
    const nextCount = Math.max(0, nextEnd - bucketEnd);
    let avgX = 0;
    let avgY = 0;
    for (let j = bucketEnd; j < nextEnd; j++) {
      const point = points[j];
      if (!point) continue;
      avgX += point.distance;
      avgY += point.elevation;
    }
    avgX /= nextCount;
    avgY /= nextCount;

    // Find point in current bucket with max triangle area
    let maxArea = -1;
    let chosen = points[bucketStart];
    const px = previous.distance;
    const py = previous.elevation;

    const currEnd = Math.min(bucketEnd, len);
    for (let j = bucketStart; j < currEnd; j++) {
      const point = points[j];
      if (!point) continue;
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
