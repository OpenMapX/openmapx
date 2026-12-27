import type { TileFeature } from "./decode";
import { distanceToPolyline, type Pt, type Ring } from "./geometry";
import { type CrossSection, isMotorRoad, layerOf, linesInMetres, type PaintPolygon } from "./roads";
import { buildUniformGrid, gridCellIndex, type UniformGrid } from "./spatial-grid";

/** Pedestrian crossing markings (spec §5.5). Metres in the tile frame. */

type Props = TileFeature["props"];
export type CrossingMarking = "zebra" | "lines" | "dashed_lines";

const ZEBRA_MARKINGS = new Set(["zebra", "yes", "ladder", "ladder:skewed", "ladder:paired"]);
const LINE_MARKINGS = new Set(["lines", "lines:paired"]);
const DASHED_MARKINGS = new Set(["dashes", "dots"]);

const STRIPE_M = 0.5;
const STRIPE_GAP_M = 0.5;
const STRIPE_LENGTH_M = 3;
const LINE_WIDTH_M = 0.2;
const LINE_SPACING_M = 3;
const DOT_M = 0.6;
const NODE_LINE_RADIUS_M = 2;
const NODE_ROAD_RADIUS_M = 3;
const MIN_SINE = 0.3;

/** The marking a crossing gets; the first matching rule of spec §5.5 wins. */
export function crossingMarking(props: Props): CrossingMarking | null {
  const markings = props.markings;
  if (typeof markings === "string" && markings !== "") {
    if (ZEBRA_MARKINGS.has(markings)) return "zebra";
    if (LINE_MARKINGS.has(markings)) return "lines";
    if (DASHED_MARKINGS.has(markings)) return "dashed_lines";
    return null;
  }
  if (props.crossing === "zebra" || props.crossing === "marked" || props.crossing_ref === "zebra")
    return "zebra";
  if (props.crossing === "traffic_signals") return "lines";
  return null;
}

/** A parallelogram centred at `c` with half-extents `a` along `u` and `b` along `v`. */
function box(c: Pt, u: Pt, a: number, v: Pt, b: number): Ring {
  return [
    [c[0] - u[0] * a - v[0] * b, c[1] - u[1] * a - v[1] * b],
    [c[0] + u[0] * a - v[0] * b, c[1] + u[1] * a - v[1] * b],
    [c[0] + u[0] * a + v[0] * b, c[1] + u[1] * a + v[1] * b],
    [c[0] - u[0] * a + v[0] * b, c[1] - u[1] * a + v[1] * b],
  ];
}

const along = (c: Pt, d: Pt, t: number): Pt => [c[0] + d[0] * t, c[1] + d[1] * t];

/**
 * Marking rings for a crossing centred at `centre`: `axis` runs across the
 * carriageway for `half` metres each way, `traffic` along the road.
 */
function markingRings(
  marking: CrossingMarking,
  centre: Pt,
  axis: Pt,
  traffic: Pt,
  half: number,
): Ring[] {
  if (marking === "zebra") {
    const count = Math.floor((2 * half + STRIPE_GAP_M) / (STRIPE_M + STRIPE_GAP_M));
    const span = count * STRIPE_M + (count - 1) * STRIPE_GAP_M;
    return Array.from({ length: count }, (_, i) =>
      box(
        along(centre, axis, -span / 2 + STRIPE_M / 2 + i * (STRIPE_M + STRIPE_GAP_M)),
        axis,
        STRIPE_M / 2,
        traffic,
        STRIPE_LENGTH_M / 2,
      ),
    );
  }
  const rings: Ring[] = [];
  for (const side of [-1, 1]) {
    const middle = along(centre, traffic, (side * LINE_SPACING_M) / 2);
    if (marking === "lines") {
      rings.push(box(middle, axis, half, traffic, LINE_WIDTH_M / 2));
      continue;
    }
    for (let t = -half; t < half - 1e-9; t += 2 * DOT_M) {
      const end = Math.min(t + DOT_M, half);
      rings.push(
        box(along(middle, axis, (t + end) / 2), axis, (end - t) / 2, traffic, LINE_WIDTH_M / 2),
      );
    }
  }
  return rings;
}

function intersect(a: Pt, b: Pt, c: Pt, d: Pt): Pt | null {
  const rx = b[0] - a[0];
  const ry = b[1] - a[1];
  const sx = d[0] - c[0];
  const sy = d[1] - c[1];
  const denominator = rx * sy - ry * sx;
  if (Math.abs(denominator) < 1e-12) return null;
  const cx = c[0] - a[0];
  const cy = c[1] - a[1];
  const t = (cx * sy - cy * sx) / denominator;
  const u = (cx * ry - cy * rx) / denominator;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? [a[0] + rx * t, a[1] + ry * t] : null;
}

const unit = (a: Pt, b: Pt): Pt => {
  const length = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  return [(b[0] - a[0]) / length, (b[1] - a[1]) / length];
};

const GRID_N = 16;

interface BoundedLine {
  pts: Pt[];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface BoundedGroup {
  lines: BoundedLine[];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface MotorRoad extends BoundedGroup {
  section: CrossSection;
  layer: number;
}

interface CrossingFeature extends BoundedGroup {
  feature: TileFeature;
}

function boundLines(rawLines: Pt[][]): BoundedGroup {
  const lines: BoundedLine[] = [];
  let gMinX = Number.POSITIVE_INFINITY;
  let gMinY = Number.POSITIVE_INFINITY;
  let gMaxX = Number.NEGATIVE_INFINITY;
  let gMaxY = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < rawLines.length; i++) {
    const pts = rawLines[i] as Pt[];
    if (pts.length === 0) continue;
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (let j = 0; j < pts.length; j++) {
      const p = pts[j] as Pt;
      if (p[0] < minX) minX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] > maxY) maxY = p[1];
    }
    lines.push({ pts, minX, minY, maxX, maxY });
    if (minX < gMinX) gMinX = minX;
    if (minY < gMinY) gMinY = minY;
    if (maxX > gMaxX) gMaxX = maxX;
    if (maxY > gMaxY) gMaxY = maxY;
  }
  return { lines, minX: gMinX, minY: gMinY, maxX: gMaxX, maxY: gMaxY };
}

function buildGroupGrid(items: readonly BoundedGroup[], pad: number): UniformGrid | null {
  if (items.length <= 8) return null;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  const boxes = new Float64Array(items.length * 4);
  for (let i = 0; i < items.length; i++) {
    const item = items[i] as BoundedGroup;
    const base = i * 4;
    if (item.lines.length === 0) {
      boxes[base] = 1;
      boxes[base + 2] = 0;
      continue;
    }
    const bMinX = item.minX - pad;
    const bMinY = item.minY - pad;
    const bMaxX = item.maxX + pad;
    const bMaxY = item.maxY + pad;
    boxes[base] = bMinX;
    boxes[base + 1] = bMinY;
    boxes[base + 2] = bMaxX;
    boxes[base + 3] = bMaxY;
    if (bMinX < minX) minX = bMinX;
    if (bMinY < minY) minY = bMinY;
    if (bMaxX > maxX) maxX = bMaxX;
    if (bMaxY > maxY) maxY = bMaxY;
  }
  if (!Number.isFinite(minX)) return null;
  return buildUniformGrid(boxes, items.length, minX, minY, maxX, maxY, GRID_N);
}

/**
 * Crossing markings over the carriageway they cross. A crossing way gives the
 * axis and spans the crossed road's width; a lone crossing node takes the
 * nearest road within 3 m, perpendicular to it. Crossings are not trimmed at
 * junctions.
 */
export function crossingPaint(
  crossings: TileFeature[],
  roads: TileFeature[],
  sections: CrossSection[],
  mpu: number,
): PaintPolygon[] {
  const motor: MotorRoad[] = [];
  for (let index = 0; index < roads.length; index++) {
    const road = roads[index] as TileFeature;
    const section = sections[index];
    if (road.type === 2 && isMotorRoad(road.props) && section) {
      const bounded = boundLines(linesInMetres(road, mpu));
      motor.push({ ...bounded, section, layer: layerOf(road.props) });
    }
  }

  const byLayer = new Map<number, Ring[]>();
  const add = (layer: number, rings: Ring[]) => {
    const list = byLayer.get(layer);
    if (list) list.push(...rings);
    else byLayer.set(layer, rings);
  };

  const crossingLines: CrossingFeature[] = [];
  for (let i = 0; i < crossings.length; i++) {
    const feature = crossings[i] as TileFeature;
    if (feature.type === 2) {
      const bounded = boundLines(linesInMetres(feature, mpu));
      crossingLines.push({ ...bounded, feature });
    }
  }

  const motorGrid = buildGroupGrid(motor, NODE_ROAD_RADIUS_M + 1e-6);
  const roadStamp = motorGrid ? new Int32Array(motor.length) : null;
  let stampId = 0;
  const candidates: number[] = [];

  const intersectCrossingWithRoad = (
    crossingFeature: CrossingFeature,
    road: MotorRoad,
    marking: CrossingMarking,
  ) => {
    if (
      crossingFeature.maxX < road.minX ||
      crossingFeature.minX > road.maxX ||
      crossingFeature.maxY < road.minY ||
      crossingFeature.minY > road.maxY
    ) {
      return;
    }
    const cLines = crossingFeature.lines;
    const rLines = road.lines;
    for (let ci = 0; ci < cLines.length; ci++) {
      const cLine = cLines[ci] as BoundedLine;
      if (
        cLine.maxX < road.minX ||
        cLine.minX > road.maxX ||
        cLine.maxY < road.minY ||
        cLine.minY > road.maxY
      ) {
        continue;
      }
      const crossing = cLine.pts;
      for (let i = 1; i < crossing.length; i++) {
        const a = crossing[i - 1] as Pt;
        const b = crossing[i] as Pt;
        const abMinX = Math.min(a[0], b[0]);
        const abMaxX = Math.max(a[0], b[0]);
        const abMinY = Math.min(a[1], b[1]);
        const abMaxY = Math.max(a[1], b[1]);
        if (abMaxX < road.minX || abMinX > road.maxX || abMaxY < road.minY || abMinY > road.maxY) {
          continue;
        }
        for (let ri = 0; ri < rLines.length; ri++) {
          const rLine = rLines[ri] as BoundedLine;
          if (
            abMaxX < rLine.minX ||
            abMinX > rLine.maxX ||
            abMaxY < rLine.minY ||
            abMinY > rLine.maxY
          ) {
            continue;
          }
          const line = rLine.pts;
          for (let j = 1; j < line.length; j++) {
            const c = line[j - 1] as Pt;
            const d = line[j] as Pt;
            const cdMinX = Math.min(c[0], d[0]);
            const cdMaxX = Math.max(c[0], d[0]);
            if (abMaxX < cdMinX || abMinX > cdMaxX) continue;
            const cdMinY = Math.min(c[1], d[1]);
            const cdMaxY = Math.max(c[1], d[1]);
            if (abMaxY < cdMinY || abMinY > cdMaxY) continue;
            const hit = intersect(a, b, c, d);
            if (!hit) continue;
            const axis = unit(a, b);
            const traffic = unit(c, d);
            const sine = Math.max(MIN_SINE, Math.abs(axis[0] * traffic[1] - axis[1] * traffic[0]));
            add(
              road.layer,
              markingRings(marking, hit, axis, traffic, road.section.width / 2 / sine),
            );
            return;
          }
        }
      }
    }
  };

  for (let idx = 0; idx < crossingLines.length; idx++) {
    const crossingFeature = crossingLines[idx] as CrossingFeature;
    if (crossingFeature.lines.length === 0) continue;
    const marking = crossingMarking(crossingFeature.feature.props);
    if (!marking) continue;
    if (motorGrid && roadStamp) {
      if (
        crossingFeature.maxX < motorGrid.minX ||
        crossingFeature.minX > motorGrid.maxX ||
        crossingFeature.maxY < motorGrid.minY ||
        crossingFeature.minY > motorGrid.maxY
      ) {
        continue;
      }
      let gx0 = Math.floor((crossingFeature.minX - motorGrid.minX) * motorGrid.invSpanX);
      let gx1 = Math.floor((crossingFeature.maxX - motorGrid.minX) * motorGrid.invSpanX);
      let gy0 = Math.floor((crossingFeature.minY - motorGrid.minY) * motorGrid.invSpanY);
      let gy1 = Math.floor((crossingFeature.maxY - motorGrid.minY) * motorGrid.invSpanY);
      if (gx0 < 0) gx0 = 0;
      else if (gx0 >= GRID_N) gx0 = GRID_N - 1;
      if (gx1 < 0) gx1 = 0;
      else if (gx1 >= GRID_N) gx1 = GRID_N - 1;
      if (gy0 < 0) gy0 = 0;
      else if (gy0 >= GRID_N) gy0 = GRID_N - 1;
      if (gy1 < 0) gy1 = 0;
      else if (gy1 >= GRID_N) gy1 = GRID_N - 1;
      stampId++;
      candidates.length = 0;
      for (let gy = gy0; gy <= gy1; gy++) {
        const row = gy * GRID_N;
        for (let gx = gx0; gx <= gx1; gx++) {
          const cell = row + gx;
          const start = motorGrid.offsets[cell] as number;
          const end = motorGrid.offsets[cell + 1] as number;
          for (let k = start; k < end; k++) {
            const roadIdx = motorGrid.indices[k] as number;
            if (roadStamp[roadIdx] !== stampId) {
              roadStamp[roadIdx] = stampId;
              candidates.push(roadIdx);
            }
          }
        }
      }
      if (candidates.length > 1) candidates.sort((a, b) => a - b);
      for (let c = 0; c < candidates.length; c++) {
        intersectCrossingWithRoad(
          crossingFeature,
          motor[candidates[c] as number] as MotorRoad,
          marking,
        );
      }
    } else {
      for (let r = 0; r < motor.length; r++) {
        intersectCrossingWithRoad(crossingFeature, motor[r] as MotorRoad, marking);
      }
    }
  }

  let crossingGrid: UniformGrid | null | undefined;
  const nearAnyCrossingLine = (p: Pt): boolean => {
    if (crossingLines.length === 0) return false;
    if (crossingGrid === undefined) {
      crossingGrid = buildGroupGrid(crossingLines, NODE_LINE_RADIUS_M + 1e-6);
    }
    const px = p[0];
    const py = p[1];
    const pad = NODE_LINE_RADIUS_M + 1e-9;
    if (crossingGrid) {
      if (
        px < crossingGrid.minX ||
        px > crossingGrid.maxX ||
        py < crossingGrid.minY ||
        py > crossingGrid.maxY
      ) {
        return false;
      }
      const cell = gridCellIndex(crossingGrid, px, py);
      const start = crossingGrid.offsets[cell] as number;
      const end = crossingGrid.offsets[cell + 1] as number;
      for (let k = start; k < end; k++) {
        const cf = crossingLines[crossingGrid.indices[k] as number] as CrossingFeature;
        if (px < cf.minX - pad || px > cf.maxX + pad || py < cf.minY - pad || py > cf.maxY + pad) {
          continue;
        }
        for (let li = 0; li < cf.lines.length; li++) {
          const line = cf.lines[li] as BoundedLine;
          if (
            px < line.minX - pad ||
            px > line.maxX + pad ||
            py < line.minY - pad ||
            py > line.maxY + pad
          ) {
            continue;
          }
          if (distanceToPolyline(p, line.pts).d <= NODE_LINE_RADIUS_M) return true;
        }
      }
      return false;
    }
    for (let i = 0; i < crossingLines.length; i++) {
      const cf = crossingLines[i] as CrossingFeature;
      if (px < cf.minX - pad || px > cf.maxX + pad || py < cf.minY - pad || py > cf.maxY + pad) {
        continue;
      }
      for (let li = 0; li < cf.lines.length; li++) {
        const line = cf.lines[li] as BoundedLine;
        if (
          px < line.minX - pad ||
          px > line.maxX + pad ||
          py < line.minY - pad ||
          py > line.maxY + pad
        ) {
          continue;
        }
        if (distanceToPolyline(p, line.pts).d <= NODE_LINE_RADIUS_M) return true;
      }
    }
    return false;
  };

  for (let f = 0; f < crossings.length; f++) {
    const feature = crossings[f] as TileFeature;
    if (feature.type !== 1) continue;
    const marking = crossingMarking(feature.props);
    if (!marking) continue;
    for (let g = 0; g < feature.geometry.length; g++) {
      const group = feature.geometry[g] as Pt[];
      for (let pi = 0; pi < group.length; pi++) {
        const point = group[pi] as Pt;
        const p: Pt = [point[0] * mpu, point[1] * mpu];
        if (nearAnyCrossingLine(p)) continue;
        const px = p[0];
        const py = p[1];
        type NodeRoadHit = { d: number; road: MotorRoad; line: Pt[]; segment: number; t: number };
        let best: NodeRoadHit | null = null;

        const considerRoad = (road: MotorRoad, current: NodeRoadHit | null): NodeRoadHit | null => {
          const lim = (current ? current.d : NODE_ROAD_RADIUS_M) + 1e-9;
          if (
            px < road.minX - lim ||
            px > road.maxX + lim ||
            py < road.minY - lim ||
            py > road.maxY + lim
          ) {
            return current;
          }
          let nextBest = current;
          for (let li = 0; li < road.lines.length; li++) {
            const line = road.lines[li] as BoundedLine;
            const lineLim = (nextBest ? nextBest.d : NODE_ROAD_RADIUS_M) + 1e-9;
            if (
              px < line.minX - lineLim ||
              px > line.maxX + lineLim ||
              py < line.minY - lineLim ||
              py > line.maxY + lineLim
            ) {
              continue;
            }
            const hit = distanceToPolyline(p, line.pts);
            if (hit.d <= NODE_ROAD_RADIUS_M && (!nextBest || hit.d < nextBest.d)) {
              nextBest = { ...hit, road, line: line.pts };
            }
          }
          return nextBest;
        };

        if (motorGrid) {
          if (
            px >= motorGrid.minX &&
            px <= motorGrid.maxX &&
            py >= motorGrid.minY &&
            py <= motorGrid.maxY
          ) {
            const cell = gridCellIndex(motorGrid, px, py);
            const start = motorGrid.offsets[cell] as number;
            const end = motorGrid.offsets[cell + 1] as number;
            for (let k = start; k < end; k++) {
              best = considerRoad(motor[motorGrid.indices[k] as number] as MotorRoad, best);
            }
          }
        } else {
          for (let r = 0; r < motor.length; r++) {
            best = considerRoad(motor[r] as MotorRoad, best);
          }
        }

        if (!best) continue;
        const c = best.line[best.segment] as Pt;
        const d = best.line[best.segment + 1] as Pt;
        const traffic = unit(c, d);
        const centre: Pt = [c[0] + (d[0] - c[0]) * best.t, c[1] + (d[1] - c[1]) * best.t];
        const axis: Pt = [-traffic[1], traffic[0]];
        add(
          best.road.layer,
          markingRings(marking, centre, axis, traffic, best.road.section.width / 2),
        );
      }
    }
  }

  return [...byLayer].map(([layer, rings]) => ({ kind: "marking" as const, layer, rings }));
}
