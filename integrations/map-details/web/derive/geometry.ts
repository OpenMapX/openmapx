/**
 * Plane geometry for derived street paint. Coordinates are metres in the tile
 * frame: x east, y south (tile units scaled by metres per unit). "Right of
 * travel" for a direction (dx, dy) is therefore (−dy, dx). Rings are open
 * (the first point is not repeated) and every output ring is an independent
 * outer ring; the encoder fixes the winding.
 */

export type Pt = [number, number];
export type Ring = Pt[];

const EPSILON = 1e-9;
const FAN_STEP_RAD = Math.PI / 6;
const MITRE_LIMIT = 2;
const INITIAL_SCRATCH_CAP = 128;
const MAX_RETAINED_SCRATCH_CAP = 4096;

let scratchPx = new Float64Array(INITIAL_SCRATCH_CAP);
let scratchPy = new Float64Array(INITIAL_SCRATCH_CAP);
let scratchUx = new Float64Array(INITIAL_SCRATCH_CAP);
let scratchUy = new Float64Array(INITIAL_SCRATCH_CAP);

function ensureScratchCapacity(n: number): void {
  if (n <= scratchPx.length || n > MAX_RETAINED_SCRATCH_CAP) return;
  let cap = scratchPx.length;
  while (cap < n) cap *= 2;
  scratchPx = new Float64Array(cap);
  scratchPy = new Float64Array(cap);
  scratchUx = new Float64Array(cap);
  scratchUy = new Float64Array(cap);
}

function dedupeIntoScratch(line: readonly Pt[], px: Float64Array, py: Float64Array): number {
  let m = 0;
  let lastX = 0;
  let lastY = 0;
  for (let i = 0; i < line.length; i++) {
    const p = line[i] as Pt;
    const x = p[0];
    const y = p[1];
    if (m === 0 || Math.abs(lastX - x) > EPSILON || Math.abs(lastY - y) > EPSILON) {
      px[m] = x;
      py[m] = y;
      lastX = x;
      lastY = y;
      m++;
    }
  }
  return m;
}

/** Signed area by the shoelace formula; positive for rings clockwise on screen (y south). */
export function ringArea(ring: readonly Pt[]): number {
  const len = ring.length;
  let sum = 0;
  for (let i = 0; i < len; i++) {
    const a = ring[i] as Pt;
    const b = ring[i + 1 < len ? i + 1 : 0] as Pt;
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum / 2;
}

export function polylineLength(line: readonly Pt[]): number {
  let length = 0;
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1] as Pt;
    const b = line[i] as Pt;
    length += Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  return length;
}

/**
 * The line widened by `halfWidth` on both sides: one quad per segment, flat
 * caps, and a fan on the outer side of each interior vertex.
 */
export function bufferPolyline(line: readonly Pt[], halfWidth: number): Ring[] {
  const len = line.length;
  if (len < 2) return [];
  if (len === 2) {
    const a = line[0] as Pt;
    const b = line[1] as Pt;
    const ax = a[0];
    const ay = a[1];
    const bx = b[0];
    const by = b[1];
    if (!(Math.abs(ax - bx) > EPSILON || Math.abs(ay - by) > EPSILON)) return [];
    const dx = bx - ax;
    const dy = by - ay;
    const segLen = Math.hypot(dx, dy);
    const ox = -(dy / segLen) * halfWidth;
    const oy = (dx / segLen) * halfWidth;
    return [
      [
        [ax + ox, ay + oy],
        [bx + ox, by + oy],
        [bx - ox, by - oy],
        [ax - ox, ay - oy],
      ],
    ];
  }
  ensureScratchCapacity(len);
  const useScratch = len <= scratchPx.length;
  const px = useScratch ? scratchPx : new Float64Array(len);
  const py = useScratch ? scratchPy : new Float64Array(len);
  const ux = useScratch ? scratchUx : new Float64Array(len);
  const uy = useScratch ? scratchUy : new Float64Array(len);
  const m = dedupeIntoScratch(line, px, py);
  if (m < 2) return [];
  const rings: Ring[] = [];
  for (let i = 0; i < m - 1; i++) {
    const ax = px[i] as number;
    const ay = py[i] as number;
    const bx = px[i + 1] as number;
    const by = py[i + 1] as number;
    const dx = bx - ax;
    const dy = by - ay;
    const segLen = Math.hypot(dx, dy);
    const dux = dx / segLen;
    const duy = dy / segLen;
    ux[i] = dux;
    uy[i] = duy;
    const ox = -duy * halfWidth;
    const oy = dux * halfWidth;
    rings.push([
      [ax + ox, ay + oy],
      [bx + ox, by + oy],
      [bx - ox, by - oy],
      [ax - ox, ay - oy],
    ]);
  }
  for (let i = 1; i < m - 1; i++) {
    const vx = px[i] as number;
    const vy = py[i] as number;
    const d1x = ux[i - 1] as number;
    const d1y = uy[i - 1] as number;
    const d2x = ux[i] as number;
    const d2y = uy[i] as number;
    const turn = d1x * d2y - d1y * d2x;
    if (Math.abs(turn) < EPSILON && d1x * d2x + d1y * d2y > 0) continue;
    // A right turn (positive on screen) opens the left side, and vice versa.
    const side = turn > 0 ? -1 : 1;
    let a1 = Math.atan2(d1x * side, -d1y * side);
    const a2 = Math.atan2(d2x * side, -d2y * side);
    let sweep = a2 - a1;
    while (sweep > Math.PI) sweep -= 2 * Math.PI;
    while (sweep < -Math.PI) sweep += 2 * Math.PI;
    const steps = Math.max(1, Math.ceil(Math.abs(sweep) / FAN_STEP_RAD));
    if (!Number.isFinite(steps) || steps < 0) {
      rings.push([[vx, vy]]);
      continue;
    }
    const stepAngle = sweep / steps;
    const fan = new Array<Pt>(steps + 2);
    fan[0] = [vx, vy];
    for (let s = 0; s <= steps; s++) {
      fan[s + 1] = [vx + Math.cos(a1) * halfWidth, vy + Math.sin(a1) * halfWidth];
      a1 += stepAngle;
    }
    rings.push(fan);
  }
  return rings;
}

/** The line moved `offset` metres to the right of travel (left when negative), mitred up to 2×. */
export function offsetPolyline(line: readonly Pt[], offset: number): Pt[] {
  const len = line.length;
  if (len === 0) return [];
  if (len === 1) {
    const p = line[0] as Pt;
    return [[p[0], p[1]]];
  }
  ensureScratchCapacity(len);
  const useScratch = len <= scratchPx.length;
  const px = useScratch ? scratchPx : new Float64Array(len);
  const py = useScratch ? scratchPy : new Float64Array(len);
  const m = dedupeIntoScratch(line, px, py);
  if (m === 0) return [];
  if (m === 1) return [[px[0] as number, py[0] as number]];
  const out = new Array<Pt>(m);
  let prevNx = 0;
  let prevNy = 0;
  for (let i = 0; i < m; i++) {
    const vx = px[i] as number;
    const vy = py[i] as number;
    let nextNx = prevNx;
    let nextNy = prevNy;
    if (i < m - 1) {
      const dx = (px[i + 1] as number) - vx;
      const dy = (py[i + 1] as number) - vy;
      const segLen = Math.hypot(dx, dy);
      nextNx = -(dy / segLen);
      nextNy = dx / segLen;
    }
    const n1x = i > 0 ? prevNx : nextNx;
    const n1y = i > 0 ? prevNy : nextNy;
    const n2x = i < m - 1 ? nextNx : prevNx;
    const n2y = i < m - 1 ? nextNy : prevNy;
    let mx = n1x + n2x;
    let my = n1y + n2y;
    const length = Math.hypot(mx, my);
    let scale = 1;
    if (length < EPSILON) {
      mx = n1x;
      my = n1y;
    } else {
      mx /= length;
      my /= length;
      scale = Math.min(MITRE_LIMIT, 1 / Math.max(mx * n1x + my * n1y, EPSILON));
    }
    out[i] = [vx + mx * offset * scale, vy + my * offset * scale];
    prevNx = nextNx;
    prevNy = nextNy;
  }
  return out;
}

/** The part of a polyline between two distances along it. */
export function slice(line: readonly Pt[], fromM: number, toM: number): Pt[] {
  const out: Pt[] = [];
  if (toM <= fromM) return out;
  let walked = 0;
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1] as Pt;
    const b = line[i] as Pt;
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (length < EPSILON) continue;
    const ux = (b[0] - a[0]) / length;
    const uy = (b[1] - a[1]) / length;
    const start = walked;
    const end = walked + length;
    walked = end;
    if (end < fromM || start > toM) continue;
    if (out.length === 0) {
      const t = Math.max(fromM, start) - start;
      out.push([a[0] + ux * t, a[1] + uy * t]);
    }
    if (end <= toM) {
      if (end > fromM) out.push([b[0], b[1]]);
    } else {
      const t = toM - start;
      out.push([a[0] + ux * t, a[1] + uy * t]);
      break;
    }
  }
  return out.length >= 2 ? out : [];
}

/** The point at a distance along a polyline and the unit direction of travel there. */
export function pointAlong(line: readonly Pt[], distance: number): { point: Pt; dir: Pt } {
  let walked = 0;
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1] as Pt;
    const b = line[i] as Pt;
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (length < EPSILON) continue;
    const dir: Pt = [(b[0] - a[0]) / length, (b[1] - a[1]) / length];
    if (walked + length >= distance || i === line.length - 1) {
      const t = Math.min(Math.max(distance - walked, 0), length);
      return { point: [a[0] + dir[0] * t, a[1] + dir[1] * t], dir };
    }
    walked += length;
  }
  const only = (line[0] ?? [0, 0]) as Pt;
  return { point: [only[0], only[1]], dir: [1, 0] };
}

/** Dash pieces along a line, restarting the phase at its start. */
export function dashes(line: readonly Pt[], dash: number, gap: number): Pt[][] {
  const step = dash + gap;
  if (line.length < 2 || dash <= 0 || step <= 0) return [];
  if (gap < 0 || dash < EPSILON) {
    const total = polylineLength(line);
    if (!Number.isFinite(total)) return [];
    const pieces: Pt[][] = [];
    for (let start = 0; start < total - EPSILON; start += step) {
      const piece = slice(line, start, Math.min(start + dash, total));
      if (piece.length >= 2) pieces.push(piece);
    }
    return pieces;
  }

  const pieces: Pt[][] = [];
  let piece: Pt[] = [];
  let fromM = 0;
  let toM = dash;
  let total = 0;
  let walked = 0;

  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1] as Pt;
    const b = line[i] as Pt;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const length = Math.hypot(dx, dy);
    if (!Number.isFinite(length)) return [];
    total += length;
    if (length < EPSILON) continue;
    const ux = dx / length;
    const uy = dy / length;
    const segStart = walked;
    const segEnd = walked + length;
    walked = segEnd;

    while (segEnd >= fromM) {
      if (piece.length === 0) {
        const t = Math.max(fromM, segStart) - segStart;
        piece.push([a[0] + ux * t, a[1] + uy * t]);
      }
      if (segEnd <= toM) {
        if (segEnd > fromM) piece.push([b[0], b[1]]);
        break;
      }
      const t = toM - segStart;
      piece.push([a[0] + ux * t, a[1] + uy * t]);
      if (piece.length >= 2) pieces.push(piece);
      piece = [];
      fromM += step;
      toM = fromM + dash;
    }
  }

  if (piece.length >= 2 && fromM < total - EPSILON) {
    pieces.push(piece);
  }
  return pieces;
}

function clipEdgeXMin(ring: Ring, min: number): Ring {
  const len = ring.length;
  if (len === 0) return [];
  const out: Ring = [];
  let previous = ring[len - 1] as Pt;
  let inPrevious = previous[0] >= min;
  for (let i = 0; i < len; i++) {
    const current = ring[i] as Pt;
    const inCurrent = current[0] >= min;
    if (inCurrent !== inPrevious) {
      out.push([
        min,
        previous[1] +
          ((current[1] - previous[1]) * (min - previous[0])) / (current[0] - previous[0]),
      ]);
    }
    if (inCurrent) out.push(current);
    previous = current;
    inPrevious = inCurrent;
  }
  return out;
}

function clipEdgeXMax(ring: Ring, max: number): Ring {
  const len = ring.length;
  if (len === 0) return [];
  const out: Ring = [];
  let previous = ring[len - 1] as Pt;
  let inPrevious = previous[0] <= max;
  for (let i = 0; i < len; i++) {
    const current = ring[i] as Pt;
    const inCurrent = current[0] <= max;
    if (inCurrent !== inPrevious) {
      out.push([
        max,
        previous[1] +
          ((current[1] - previous[1]) * (max - previous[0])) / (current[0] - previous[0]),
      ]);
    }
    if (inCurrent) out.push(current);
    previous = current;
    inPrevious = inCurrent;
  }
  return out;
}

function clipEdgeYMin(ring: Ring, min: number): Ring {
  const len = ring.length;
  if (len === 0) return [];
  const out: Ring = [];
  let previous = ring[len - 1] as Pt;
  let inPrevious = previous[1] >= min;
  for (let i = 0; i < len; i++) {
    const current = ring[i] as Pt;
    const inCurrent = current[1] >= min;
    if (inCurrent !== inPrevious) {
      out.push([
        previous[0] +
          ((current[0] - previous[0]) * (min - previous[1])) / (current[1] - previous[1]),
        min,
      ]);
    }
    if (inCurrent) out.push(current);
    previous = current;
    inPrevious = inCurrent;
  }
  return out;
}

function clipEdgeYMax(ring: Ring, max: number): Ring {
  const len = ring.length;
  if (len === 0) return [];
  const out: Ring = [];
  let previous = ring[len - 1] as Pt;
  let inPrevious = previous[1] <= max;
  for (let i = 0; i < len; i++) {
    const current = ring[i] as Pt;
    const inCurrent = current[1] <= max;
    if (inCurrent !== inPrevious) {
      out.push([
        previous[0] +
          ((current[0] - previous[0]) * (max - previous[1])) / (current[1] - previous[1]),
        max,
      ]);
    }
    if (inCurrent) out.push(current);
    previous = current;
    inPrevious = inCurrent;
  }
  return out;
}

/** Sutherland-Hodgman clip of one ring to the square [min, max]²; null when empty/degenerate. */
export function clipRingToSquare(ring: Ring, min: number, max: number): Ring | null {
  const len = ring.length;
  if (len < 3 || Number.isNaN(min) || Number.isNaN(max) || min >= max) return null;
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < len; i++) {
    const p = ring[i] as Pt;
    const x = p[0];
    const y = p[1];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  if (maxX < min || minX > max || maxY < min || minY > max) return null;
  if (minX >= min && maxX <= max && minY >= min && maxY <= max) {
    return Math.abs(ringArea(ring)) > EPSILON ? ring.slice() : null;
  }
  let clipped: Ring = ring;
  if (minX < min) {
    clipped = clipEdgeXMin(clipped, min);
    if (clipped.length === 0) return null;
  }
  if (maxX > max) {
    clipped = clipEdgeXMax(clipped, max);
    if (clipped.length === 0) return null;
  }
  if (minY < min) {
    clipped = clipEdgeYMin(clipped, min);
    if (clipped.length === 0) return null;
  }
  if (maxY > max) {
    clipped = clipEdgeYMax(clipped, max);
    if (clipped.length === 0) return null;
  }
  return clipped.length >= 3 && Math.abs(ringArea(clipped)) > EPSILON ? clipped : null;
}

/** Sutherland-Hodgman clip of each ring to the square [min, max]²; empty rings are dropped. */
export function clipRingsToSquare(rings: readonly Ring[], min: number, max: number): Ring[] {
  const out: Ring[] = [];
  for (let i = 0; i < rings.length; i++) {
    const clipped = clipRingToSquare(rings[i] as Ring, min, max);
    if (clipped) out.push(clipped);
  }
  return out;
}

function inRing(p: Pt, ring: readonly Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i] as Pt;
    const b = ring[j] as Pt;
    if (
      a[1] > p[1] !== b[1] > p[1] &&
      p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]
    )
      inside = !inside;
  }
  return inside;
}

export function pointInPolygon(
  p: Pt,
  outer: readonly Pt[],
  holes: readonly (readonly Pt[])[],
): boolean {
  return inRing(p, outer) && !holes.some((hole) => inRing(p, hole));
}

/** Distance from a point to a polyline, with the nearest segment and the position along it (0..1). */
export function distanceToPolyline(
  p: Pt,
  line: readonly Pt[],
): { d: number; segment: number; t: number } {
  const px = p[0];
  const py = p[1];
  let bestD = Number.POSITIVE_INFINITY;
  let bestDSq = Number.POSITIVE_INFINITY;
  let bestSegment = -1;
  let bestT = 0;
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1] as Pt;
    const b = line[i] as Pt;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const lengthSq = dx * dx + dy * dy;
    const t =
      lengthSq < EPSILON
        ? 0
        : Math.min(1, Math.max(0, ((px - a[0]) * dx + (py - a[1]) * dy) / lengthSq));
    const ex = px - (a[0] + dx * t);
    const ey = py - (a[1] + dy * t);
    const distSq = ex * ex + ey * ey;
    if (bestSegment !== -1 && distSq > bestDSq + 1e-12 * Math.max(1, bestDSq)) continue;
    const d = Math.hypot(ex, ey);
    if (d < bestD) {
      bestD = d;
      bestDSq = d * d;
      bestSegment = i - 1;
      bestT = t;
    }
  }
  return { d: bestD, segment: bestSegment, t: bestT };
}

/** Convex hull (Andrew's monotone chain), as an open ring. */
export function convexHull(points: readonly Pt[]): Ring {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (sorted.length < 3) return sorted.map((p) => [p[0], p[1]]);
  const cross = (o: Pt, a: Pt, b: Pt) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: Pt[] = [];
  for (const p of sorted) {
    while (
      lower.length >= 2 &&
      cross(lower[lower.length - 2] as Pt, lower[lower.length - 1] as Pt, p) <= 0
    )
      lower.pop();
    lower.push(p);
  }
  const upper: Pt[] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i] as Pt;
    while (
      upper.length >= 2 &&
      cross(upper[upper.length - 2] as Pt, upper[upper.length - 1] as Pt, p) <= 0
    )
      upper.pop();
    upper.push(p);
  }
  return [...lower.slice(0, -1), ...upper.slice(0, -1)].map((p) => [p[0], p[1]]);
}

/** Minimum-area enclosing rectangle of a convex hull (rotating calipers); `axis` runs along the long side. */
export function minAreaRect(hull: readonly Pt[]): {
  centre: Pt;
  axis: Pt;
  length: number;
  width: number;
} {
  let best = {
    area: Number.POSITIVE_INFINITY,
    centre: [0, 0] as Pt,
    axis: [1, 0] as Pt,
    length: 0,
    width: 0,
  };
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i] as Pt;
    const b = hull[(i + 1) % hull.length] as Pt;
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (length < EPSILON) continue;
    const u: Pt = [(b[0] - a[0]) / length, (b[1] - a[1]) / length];
    const v: Pt = [-u[1], u[0]];
    let minU = Number.POSITIVE_INFINITY;
    let maxU = Number.NEGATIVE_INFINITY;
    let minV = Number.POSITIVE_INFINITY;
    let maxV = Number.NEGATIVE_INFINITY;
    for (const p of hull) {
      const pu = p[0] * u[0] + p[1] * u[1];
      const pv = p[0] * v[0] + p[1] * v[1];
      minU = Math.min(minU, pu);
      maxU = Math.max(maxU, pu);
      minV = Math.min(minV, pv);
      maxV = Math.max(maxV, pv);
    }
    const area = (maxU - minU) * (maxV - minV);
    if (area < best.area) {
      const cu = (minU + maxU) / 2;
      const cv = (minV + maxV) / 2;
      const centre: Pt = [u[0] * cu + v[0] * cv, u[1] * cu + v[1] * cv];
      const alongU = maxU - minU >= maxV - minV;
      best = {
        area,
        centre,
        axis: alongU ? u : v,
        length: Math.max(maxU - minU, maxV - minV),
        width: Math.min(maxU - minU, maxV - minV),
      };
    }
  }
  return { centre: best.centre, axis: best.axis, length: best.length, width: best.width };
}

/** Place template rings (metres, centred, long axis +y) at `centre` with +y along `axis`. */
export function transformTemplate(
  rings: readonly Ring[],
  centre: Pt,
  axis: Pt,
  scale: number,
): Ring[] {
  const across: Pt = [-axis[1], axis[0]];
  return rings.map((ring) =>
    ring.map(([u, v]) => [
      centre[0] + (axis[0] * v + across[0] * u) * scale,
      centre[1] + (axis[1] * v + across[1] * u) * scale,
    ]),
  );
}
