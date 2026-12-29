import { fromWebMercator } from "../mercator.js";
import type { IsochroneLattice } from "./lattice.js";

type Point = [number, number];

function pointInRing(point: Point, ring: readonly Point[]): boolean {
  let contained = false;
  for (let i = 0, j = ring.length - 2; i < ring.length - 1; j = i, i += 1) {
    const current = ring[i];
    const previous = ring[j];
    if (!current || !previous) continue;
    const [xi, yi] = current;
    const [xj, yj] = previous;
    const straddles = yi > point[1] !== yj > point[1];
    if (straddles && point[0] < ((xj - xi) * (point[1] - yi)) / (yj - yi) + xi) {
      contained = !contained;
    }
  }
  return contained;
}

function orientSign(p: Point, q: Point, r: Point): number {
  return Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
}

function segmentsIntersect(a: Point, b: Point, c: Point, d: Point): boolean {
  return orientSign(a, b, c) !== orientSign(a, b, d) && orientSign(c, d, a) !== orientSign(c, d, b);
}

const SWEEP_LINE_SEGMENT_THRESHOLD = 32;

function selfIntersects(ring: readonly Point[]): boolean {
  const segCount = ring.length - 1;
  if (segCount < 4) return false;

  if (segCount <= SWEEP_LINE_SEGMENT_THRESHOLD) {
    for (let i = 0; i < segCount; i += 1) {
      const a = ring[i];
      const b = ring[i + 1];
      if (!a || !b) continue;
      const aMinX = Math.min(a[0], b[0]);
      const aMaxX = Math.max(a[0], b[0]);
      const aMinY = Math.min(a[1], b[1]);
      const aMaxY = Math.max(a[1], b[1]);
      // The first and last segments legitimately share the closing vertex.
      const jEnd = i === 0 ? segCount - 1 : segCount;
      for (let j = i + 2; j < jEnd; j += 1) {
        const c = ring[j];
        const d = ring[j + 1];
        if (!c || !d) continue;
        const cMinX = Math.min(c[0], d[0]);
        const cMaxX = Math.max(c[0], d[0]);
        if (aMaxX < cMinX || cMaxX < aMinX) continue;
        const cMinY = Math.min(c[1], d[1]);
        const cMaxY = Math.max(c[1], d[1]);
        if (aMaxY < cMinY || cMaxY < aMinY) continue;
        if (segmentsIntersect(a, b, c, d)) return true;
      }
    }
    return false;
  }

  const minX = new Float64Array(segCount);
  const maxX = new Float64Array(segCount);
  const minY = new Float64Array(segCount);
  const maxY = new Float64Array(segCount);
  const order = new Int32Array(segCount);

  for (let i = 0; i < segCount; i += 1) {
    const a = ring[i];
    const b = ring[i + 1];
    order[i] = i;
    if (!a || !b) {
      minX[i] = Infinity;
      maxX[i] = -Infinity;
      minY[i] = Infinity;
      maxY[i] = -Infinity;
      continue;
    }
    const ax = a[0];
    const ay = a[1];
    const bx = b[0];
    const by = b[1];
    minX[i] = Math.min(ax, bx);
    maxX[i] = Math.max(ax, bx);
    minY[i] = Math.min(ay, by);
    maxY[i] = Math.max(ay, by);
  }

  order.sort((ea, eb) => (minX[ea] ?? 0) - (minX[eb] ?? 0));

  for (let p = 0; p < segCount; p += 1) {
    const ea = order[p];
    if (ea === undefined) continue;
    const eaMaxX = maxX[ea] ?? -Infinity;
    const eaMinY = minY[ea] ?? Infinity;
    const eaMaxY = maxY[ea] ?? -Infinity;
    const a = ring[ea];
    const b = ring[ea + 1];
    if (!a || !b) continue;
    for (let q = p + 1; q < segCount; q += 1) {
      const eb = order[q];
      if (eb === undefined) continue;
      if ((minX[eb] ?? Infinity) > eaMaxX) break;
      if ((maxY[eb] ?? -Infinity) < eaMinY || (minY[eb] ?? Infinity) > eaMaxY) continue;
      const diff = ea > eb ? ea - eb : eb - ea;
      if (diff <= 1 || diff === segCount - 1) continue;
      const c = ring[eb];
      const d = ring[eb + 1];
      if (c && d && segmentsIntersect(a, b, c, d)) return true;
    }
  }
  return false;
}

function douglasPeucker(points: readonly Point[], tolerance: number): Point[] {
  const n = points.length;
  if (n < 3) return [...points];
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;

  const stackStart: number[] = [0];
  const stackEnd: number[] = [n - 1];

  while (stackStart.length > 0) {
    const startIdx = stackStart.pop();
    const endIdx = stackEnd.pop();
    if (startIdx === undefined || endIdx === undefined || endIdx - startIdx < 2) continue;
    const start = points[startIdx];
    const end = points[endIdx];
    if (!start || !end) continue;

    let maxDistance = -1;
    let index = startIdx;
    const sx = start[0];
    const sy = start[1];
    const ex = end[0];
    const ey = end[1];
    const dx = ex - sx;
    const dy = ey - sy;
    const span = Math.hypot(dx, dy);

    if (span === 0) {
      for (let i = startIdx + 1; i < endIdx; i += 1) {
        const point = points[i];
        if (!point) continue;
        const distance = Math.hypot(point[0] - sx, point[1] - sy);
        if (distance > maxDistance) {
          maxDistance = distance;
          index = i;
        }
      }
    } else {
      const exSy = ex * sy;
      const eySx = ey * sx;
      for (let i = startIdx + 1; i < endIdx; i += 1) {
        const point = points[i];
        if (!point) continue;
        const distance = Math.abs(dy * point[0] - dx * point[1] + exSy - eySx) / span;
        if (distance > maxDistance) {
          maxDistance = distance;
          index = i;
        }
      }
    }

    if (maxDistance > tolerance) {
      keep[index] = 1;
      stackStart.push(index, startIdx);
      stackEnd.push(endIdx, index);
    }
  }

  const result: Point[] = [];
  for (let i = 0; i < n; i += 1) {
    if (keep[i] === 1) {
      const point = points[i];
      if (point) result.push(point);
    }
  }
  return result;
}

/**
 * Douglas-Peucker a closed ring, reverting whenever the result would be
 * degenerate or self-intersecting.
 *
 * Simplification must never claim more precision than the lattice supports, so
 * callers pass a tolerance derived from the spacing.
 */
export function simplifyRing(ring: readonly Point[], tolerance: number): Point[] {
  if (ring.length <= 4) return [...ring];
  const simplified = douglasPeucker(ring, tolerance);
  if (simplified.length < 4) return [...ring];
  const first = simplified[0];
  const last = simplified.at(-1);
  if (!first || !last) return [...ring];
  if (first[0] !== last[0] || first[1] !== last[1]) simplified.push([first[0], first[1]]);
  if (simplified.length < 4) return [...ring];
  if (selfIntersects(simplified)) return [...ring];
  return simplified;
}

interface PreparedRing {
  ring: Point[];
  signedArea: number;
  absArea: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function prepareRing(ring: Point[]): PreparedRing {
  let areaSum = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let previous: Point | undefined;
  for (let i = 0; i < ring.length; i += 1) {
    const point = ring[i];
    if (!point) continue;
    const x = point[0];
    const y = point[1];
    if (previous) areaSum += previous[0] * y - x * previous[1];
    previous = point;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const area = areaSum / 2;
  return {
    ring,
    signedArea: area,
    absArea: Math.abs(area),
    minX,
    minY,
    maxX,
    maxY,
  };
}

function orientPrepared(entry: PreparedRing, counterClockwise: boolean): Point[] {
  const isCounterClockwise = entry.signedArea > 0;
  return isCounterClockwise === counterClockwise ? entry.ring : [...entry.ring].reverse();
}

/**
 * Assemble traced rings into an RFC 7946 geometry.
 *
 * Rings are classified by containment depth: even depth is an exterior, odd
 * depth is a hole in the smallest ring that contains it. Exteriors are wound
 * counter-clockwise and holes clockwise, then coordinates are unprojected.
 */
export function ringsToGeometry(
  rings: readonly Point[][],
  lattice: IsochroneLattice,
): GeoJSON.Polygon | GeoJSON.MultiPolygon | null {
  if (rings.length === 0) return null;

  const tolerance = lattice.spacing * 0.25;
  const prepared: PreparedRing[] = [];
  for (let i = 0; i < rings.length; i += 1) {
    const raw = rings[i];
    if (!raw) continue;
    const simplified = simplifyRing(raw, tolerance);
    if (simplified.length >= 4) {
      prepared.push(prepareRing(simplified));
    }
  }
  if (prepared.length === 0) return null;

  // Largest first, so a ring's containing parent is always already indexed.
  prepared.sort((a, b) => b.absArea - a.absArea);

  const parentOf = new Map<number, number>();
  for (let child = 0; child < prepared.length; child += 1) {
    const childEntry = prepared[child];
    const start = childEntry?.ring[0];
    if (!start) continue;
    const sx = start[0];
    const sy = start[1];
    for (let parent = 0; parent < child; parent += 1) {
      const parentEntry = prepared[parent];
      if (!parentEntry) continue;
      if (
        sx < parentEntry.minX ||
        sx > parentEntry.maxX ||
        sy < parentEntry.minY ||
        sy > parentEntry.maxY
      ) {
        continue;
      }
      if (pointInRing(start, parentEntry.ring)) parentOf.set(child, parent);
    }
  }

  const depthOf = (index: number): number => {
    let depth = 0;
    let cursor = parentOf.get(index);
    while (cursor !== undefined) {
      depth += 1;
      cursor = parentOf.get(cursor);
    }
    return depth;
  };

  const polygons: Point[][][] = [];
  const exteriorSlot = new Map<number, number>();
  for (let index = 0; index < prepared.length; index += 1) {
    const entry = prepared[index];
    if (!entry) continue;
    if (depthOf(index) % 2 === 0) {
      exteriorSlot.set(index, polygons.length);
      polygons.push([orientPrepared(entry, true)]);
    }
  }
  for (let index = 0; index < prepared.length; index += 1) {
    const entry = prepared[index];
    if (!entry || depthOf(index) % 2 === 0) continue;
    const parent = parentOf.get(index);
    const slot = parent === undefined ? undefined : exteriorSlot.get(parent);
    if (slot === undefined) continue;
    polygons[slot]?.push(orientPrepared(entry, false));
  }

  const unproject = (ring: Point[]): number[][] =>
    ring.map(([x, y]) => {
      const [lng, lat] = fromWebMercator(x, y);
      return [Number(lng.toFixed(6)), Number(lat.toFixed(6))];
    });

  const projected = polygons.map((polygon) => polygon.map(unproject));
  const [only] = projected;
  if (projected.length === 1 && only) return { type: "Polygon", coordinates: only };
  return { type: "MultiPolygon", coordinates: projected };
}
