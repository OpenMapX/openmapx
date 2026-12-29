import type { IsochroneLattice } from "./lattice.js";

type Point = [number, number];

/** A lattice corner is "inside" when it is reachable within the threshold. */
function inside(value: number | null, threshold: number): boolean {
  return value !== null && value <= threshold;
}

/**
 * Where the contour crosses the segment between two lattice corners.
 *
 * Linear interpolation is only defined when both endpoints carry a real travel
 * time. When one endpoint is unreachable there is no gradient to interpolate
 * along, so the crossing goes to the midpoint: any other choice would invent a
 * boundary position out of a sentinel's magnitude.
 */
function crossingFraction(a: number | null, b: number | null, threshold: number): number {
  if (a === null || b === null) return 0.5;
  const span = b - a;
  if (span === 0) return 0.5;
  return Math.min(1, Math.max(0, (threshold - a) / span));
}

function edgeBottom(
  x0: number,
  y0: number,
  spacing: number,
  sw: number | null,
  se: number | null,
  thresholdSeconds: number,
): Point {
  return [x0 + crossingFraction(sw, se, thresholdSeconds) * spacing, y0];
}

function edgeRight(
  x1: number,
  y0: number,
  spacing: number,
  se: number | null,
  ne: number | null,
  thresholdSeconds: number,
): Point {
  return [x1, y0 + crossingFraction(se, ne, thresholdSeconds) * spacing];
}

function edgeTop(
  x0: number,
  y1: number,
  spacing: number,
  nw: number | null,
  ne: number | null,
  thresholdSeconds: number,
): Point {
  return [x0 + crossingFraction(nw, ne, thresholdSeconds) * spacing, y1];
}

function edgeLeft(
  x0: number,
  y0: number,
  spacing: number,
  sw: number | null,
  nw: number | null,
  thresholdSeconds: number,
): Point {
  return [x0, y0 + crossingFraction(sw, nw, thresholdSeconds) * spacing];
}

// Saddles (5 and 10) are ambiguous. Disambiguate on the mean of the corners;
// if any corner is unreachable, resolve as separated so the contour never
// bridges what is probably a barrier.
function isSaddleJoined(
  sw: number | null,
  se: number | null,
  ne: number | null,
  nw: number | null,
  thresholdSeconds: number,
): boolean {
  if (sw === null || se === null || ne === null || nw === null) return false;
  return (sw + se + ne + nw) / 4 <= thresholdSeconds;
}

/**
 * Trace closed contour rings of `{ value <= thresholdSeconds }`.
 *
 * Segments are emitted per cell and then stitched into rings, which keeps the
 * cell logic free of any global traversal state. Coordinates are Web Mercator
 * metres; the caller unprojects.
 */
export function traceContourRings(
  field: readonly (number | null)[],
  lattice: IsochroneLattice,
  thresholdSeconds: number,
): Point[][] {
  const { nx, ny, originX, originY, spacing } = lattice;
  if (field.length !== nx * ny) {
    throw new RangeError(`field length ${field.length} does not match lattice ${nx}x${ny}`);
  }

  // The lattice is walked with one ring of virtual unreachable points around
  // it. A contour that reaches the sampled edge then closes against that border
  // instead of running off as an open chain the stitcher would have to discard,
  // which would silently drop the entire polygon whenever the reachable area
  // extends past the requested bbox, the common case for a wide time budget.
  const segments: Array<[Point, Point]> = [];

  for (let row = -1; row < ny; row += 1) {
    const rowValid = row >= 0 && row < ny;
    const nextRow = row + 1;
    const nextRowValid = nextRow >= 0 && nextRow < ny;
    const rowOffset = row * nx;
    const nextRowOffset = nextRow * nx;
    const y0 = originY + row * spacing;
    const y1 = originY + nextRow * spacing;

    let sw: number | null = null;
    let nw: number | null = null;
    let swInside = 0;
    let nwInside = 0;

    for (let column = -1; column < nx; column += 1) {
      const nextCol = column + 1;
      const se = rowValid && nextCol < nx ? (field[rowOffset + nextCol] ?? null) : null;
      const ne = nextRowValid && nextCol < nx ? (field[nextRowOffset + nextCol] ?? null) : null;
      const seInside = inside(se, thresholdSeconds) ? 1 : 0;
      const neInside = inside(ne, thresholdSeconds) ? 1 : 0;

      const code = swInside | (seInside << 1) | (neInside << 2) | (nwInside << 3);
      if (code !== 0 && code !== 15) {
        const x0 = originX + column * spacing;
        const x1 = originX + nextCol * spacing;

        // Directions matter: a case and its complement (code and 15-code) trace
        // the same cut but must run opposite ways, so that adjacent cells meet
        // head-to-tail and the stitcher can chain them into a ring. Emitting both
        // members of a pair in the same direction produces segments that never
        // join and therefore no rings at all.
        switch (code) {
          case 1:
            segments.push([
              edgeLeft(x0, y0, spacing, sw, nw, thresholdSeconds),
              edgeBottom(x0, y0, spacing, sw, se, thresholdSeconds),
            ]);
            break;
          case 14:
            segments.push([
              edgeBottom(x0, y0, spacing, sw, se, thresholdSeconds),
              edgeLeft(x0, y0, spacing, sw, nw, thresholdSeconds),
            ]);
            break;
          case 2:
            segments.push([
              edgeBottom(x0, y0, spacing, sw, se, thresholdSeconds),
              edgeRight(x1, y0, spacing, se, ne, thresholdSeconds),
            ]);
            break;
          case 13:
            segments.push([
              edgeRight(x1, y0, spacing, se, ne, thresholdSeconds),
              edgeBottom(x0, y0, spacing, sw, se, thresholdSeconds),
            ]);
            break;
          case 3:
            segments.push([
              edgeLeft(x0, y0, spacing, sw, nw, thresholdSeconds),
              edgeRight(x1, y0, spacing, se, ne, thresholdSeconds),
            ]);
            break;
          case 12:
            segments.push([
              edgeRight(x1, y0, spacing, se, ne, thresholdSeconds),
              edgeLeft(x0, y0, spacing, sw, nw, thresholdSeconds),
            ]);
            break;
          case 4:
            segments.push([
              edgeRight(x1, y0, spacing, se, ne, thresholdSeconds),
              edgeTop(x0, y1, spacing, nw, ne, thresholdSeconds),
            ]);
            break;
          case 11:
            segments.push([
              edgeTop(x0, y1, spacing, nw, ne, thresholdSeconds),
              edgeRight(x1, y0, spacing, se, ne, thresholdSeconds),
            ]);
            break;
          case 6:
            segments.push([
              edgeBottom(x0, y0, spacing, sw, se, thresholdSeconds),
              edgeTop(x0, y1, spacing, nw, ne, thresholdSeconds),
            ]);
            break;
          case 9:
            segments.push([
              edgeTop(x0, y1, spacing, nw, ne, thresholdSeconds),
              edgeBottom(x0, y0, spacing, sw, se, thresholdSeconds),
            ]);
            break;
          case 7:
            segments.push([
              edgeLeft(x0, y0, spacing, sw, nw, thresholdSeconds),
              edgeTop(x0, y1, spacing, nw, ne, thresholdSeconds),
            ]);
            break;
          case 8:
            segments.push([
              edgeTop(x0, y1, spacing, nw, ne, thresholdSeconds),
              edgeLeft(x0, y0, spacing, sw, nw, thresholdSeconds),
            ]);
            break;
          case 5:
            // SW and NE inside. Separated bounds each inside corner on its own;
            // joined instead bounds the two outside corners, SE and NW.
            if (isSaddleJoined(sw, se, ne, nw, thresholdSeconds)) {
              segments.push(
                [
                  edgeRight(x1, y0, spacing, se, ne, thresholdSeconds),
                  edgeBottom(x0, y0, spacing, sw, se, thresholdSeconds),
                ],
                [
                  edgeLeft(x0, y0, spacing, sw, nw, thresholdSeconds),
                  edgeTop(x0, y1, spacing, nw, ne, thresholdSeconds),
                ],
              );
            } else {
              segments.push(
                [
                  edgeLeft(x0, y0, spacing, sw, nw, thresholdSeconds),
                  edgeBottom(x0, y0, spacing, sw, se, thresholdSeconds),
                ],
                [
                  edgeRight(x1, y0, spacing, se, ne, thresholdSeconds),
                  edgeTop(x0, y1, spacing, nw, ne, thresholdSeconds),
                ],
              );
            }
            break;
          case 10:
            // SE and NW inside; the mirror of case 5.
            if (isSaddleJoined(sw, se, ne, nw, thresholdSeconds)) {
              segments.push(
                [
                  edgeBottom(x0, y0, spacing, sw, se, thresholdSeconds),
                  edgeLeft(x0, y0, spacing, sw, nw, thresholdSeconds),
                ],
                [
                  edgeTop(x0, y1, spacing, nw, ne, thresholdSeconds),
                  edgeRight(x1, y0, spacing, se, ne, thresholdSeconds),
                ],
              );
            } else {
              segments.push(
                [
                  edgeBottom(x0, y0, spacing, sw, se, thresholdSeconds),
                  edgeRight(x1, y0, spacing, se, ne, thresholdSeconds),
                ],
                [
                  edgeTop(x0, y1, spacing, nw, ne, thresholdSeconds),
                  edgeLeft(x0, y0, spacing, sw, nw, thresholdSeconds),
                ],
              );
            }
            break;
          default:
            break;
        }
      }

      sw = se;
      nw = ne;
      swInside = seInside;
      nwInside = neInside;
    }
  }

  return stitchRings(segments, spacing);
}

const KEY_PRECISION = 1e6;

function key(point: Point): string {
  return `${Math.round(point[0] * KEY_PRECISION)}:${Math.round(point[1] * KEY_PRECISION)}`;
}

/** Join shared endpoints into closed rings; open chains are closed explicitly. */
function stitchRings(segments: Array<[Point, Point]>, spacing: number): Point[][] {
  const n = segments.length;
  if (n === 0) return [];

  const startKeys = new Array<string>(n);
  const endKeys = new Array<string>(n);
  const starts = new Map<string, number[]>();

  for (let i = 0; i < n; i += 1) {
    const segment = segments[i];
    if (!segment) continue;
    const startKey = key(segment[0]);
    const endKey = key(segment[1]);
    startKeys[i] = startKey;
    endKeys[i] = endKey;
    const bucket = starts.get(startKey);
    if (bucket) bucket.push(i);
    else starts.set(startKey, [i]);
  }

  const used = new Uint8Array(n);
  const rings: Point[][] = [];

  for (let i = 0; i < n; i += 1) {
    if (used[i] === 1) continue;
    const segment = segments[i];
    if (!segment) continue;
    used[i] = 1;
    const head = segment[0];
    const headKey = startKeys[i];
    let tail = segment[1];
    let tailKey = endKeys[i];
    const ring: Point[] = [head, tail];

    // Follow shared endpoints until the chain closes or runs out. The guard
    // bounds the walk at the total segment count so a malformed field cannot
    // spin here.
    for (let guard = 0; guard <= n; guard += 1) {
      if (tailKey === headKey && ring.length > 2) break;
      const candidates = tailKey !== undefined ? starts.get(tailKey) : undefined;
      if (!candidates) break;
      let nextIndex = -1;
      for (let c = 0; c < candidates.length; c += 1) {
        const candidate = candidates[c];
        if (candidate !== undefined && used[candidate] === 0) {
          nextIndex = candidate;
          break;
        }
      }
      if (nextIndex === -1) break;
      used[nextIndex] = 1;
      const nextSegment = segments[nextIndex];
      if (!nextSegment) break;
      tail = nextSegment[1];
      tailKey = endKeys[nextIndex];
      ring.push(tail);
    }

    if (ring.length < 4) continue;
    if (headKey !== tailKey) {
      // An open chain means the contour left the sampled bbox. Close it so the
      // ring is a valid polygon boundary; the clip is reported in metadata.
      const gap = Math.hypot(head[0] - tail[0], head[1] - tail[1]);
      if (gap > spacing * 4) continue;
      ring.push(head);
    }
    rings.push(ring);
  }

  return rings;
}
