import type { DecodedTile, TileFeature } from "./decode";
import { type Instances, InstanceWriter, type ModelKind } from "./forest";
import { distanceToPolyline, type Pt, pointAlong, polylineLength } from "./geometry";
import { hash2, unit } from "./hash";
import { crossSection, isMotorRoad } from "./roads";
import { buildUniformGrid, gridCellIndex, type UniformGrid } from "./spatial-grid";
import { metresPerUnit } from "./units";
import {
  direction,
  signalDirection,
  stopDirection,
  treeCirc,
  treeCrown,
  treeHeight,
} from "./validate";

/**
 * Street trees, lamps, traffic signals and benches from the street detail
 * tile of a z16 cell (spec §5.9). Positions are scene metres: x east, y north
 * of the cell's south-west corner. Headings rotate the model's +y (its front)
 * counter-clockwise from north.
 */

const ROW_SPACING_M = 8;
const ROW_JITTER_M = 1;
const DEFAULT_TREE_HEIGHT_M = 10;
const CROWN_PER_HEIGHT = 0.6;
const TRUNK_TO_HEIGHT = 46;
const LAMP_HEIGHT_M = 6;
const SIGNAL_HEIGHT_M = 3.5;
const SIGN_HEIGHT_M = 2.2;
const BENCH_HEIGHT_M = 0.9;
const LAMP_ROAD_RADIUS_M = 15;
const SIGNAL_ROAD_RADIUS_M = 3;
const BENCH_ROAD_RADIUS_M = 10;
const MAX_ROAD_QUERY_RADIUS_M = Math.max(
  LAMP_ROAD_RADIUS_M,
  SIGNAL_ROAD_RADIUS_M,
  BENCH_ROAD_RADIUS_M,
);
const BENCH_MIN_DISTANCE_M = 1;
const VERTEX_TOLERANCE_UNITS = 0.5;
const ROAD_GRID_N = 16;
const VERTEX_HASH_BIAS = 0x800000;
const VERTEX_HASH_STRIDE = 0x1000000;
const VERTEX_HASH_LIMIT = 4_000_000;

interface SceneRoad {
  feature: TileFeature;
  /** Scene metres, oriented along travel. */
  lines: Pt[][];
  /** Tile units, oriented along travel. */
  tileLines: Pt[][];
  width: number;
  oneway: boolean;
  motor: boolean;
  /** The lines were reversed for `oneway=-1`, so OSM's forward runs against them. */
  reversed: boolean;
}

interface RoadLineEntry {
  road: SceneRoad;
  line: Pt[];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface InteriorVertex {
  roadIdx: number;
  lineIdx: number;
  k: number;
  x: number;
  y: number;
}

/** Heading that turns a model's front (+y) to face along `v`. */
const headingAlong = (v: Pt) => Math.atan2(v[1], v[0]) - Math.PI / 2;

function polylineSegmentLength(line: readonly Pt[], fromIndex: number, toIndex: number): number {
  let length = 0;
  for (let i = fromIndex + 1; i <= toIndex; i++) {
    const a = line[i - 1] as Pt;
    const b = line[i] as Pt;
    length += Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  return length;
}

function buildRoadGrid(entries: readonly RoadLineEntry[], size: number): UniformGrid | null {
  if (entries.length <= 8 || !(size > 0)) return null;
  const pad = MAX_ROAD_QUERY_RADIUS_M + 1e-6;
  const boxes = new Float64Array(entries.length * 4);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i] as RoadLineEntry;
    const base = i * 4;
    boxes[base] = e.minX - pad;
    boxes[base + 1] = e.minY - pad;
    boxes[base + 2] = e.maxX + pad;
    boxes[base + 3] = e.maxY + pad;
  }
  return buildUniformGrid(boxes, entries.length, 0, 0, size, size, ROAD_GRID_N);
}

/**
 * Derive the street objects whose anchors lie inside the cell; `street` is the
 * cell's own z16 street detail tile.
 */
export function streetObjects(
  street: DecodedTile,
  cell: { x: number; y: number },
  leftHand: boolean,
): Instances[] {
  const extent = street.extent;
  const mpu = metresPerUnit(16, cell.y, extent);
  const size = extent * mpu;
  const toScene = ([px, py]: Pt): Pt => [px * mpu, (extent - py) * mpu];
  const inCell = ([x, y]: Pt) => x >= 0 && x < size && y >= 0 && y < size;
  const writer = new InstanceWriter();
  const signalNodes: number[] = [];
  const place = (
    kind: ModelKind,
    at: Pt,
    heading: number,
    height: number,
    crown: number,
    h: number,
    signalNode?: Pt,
  ) => {
    if (!inCell(at)) return;
    if (kind === "signal") {
      const node = signalNode ?? at;
      signalNodes.push(node[0], node[1]);
    }
    writer.push8(kind, at[0], at[1], heading, height, crown, Math.floor(unit(h, 7) * 4), 0, 1);
  };

  const roads: SceneRoad[] = [];
  const roadLines: RoadLineEntry[] = [];
  for (const road of street.layers.roads ?? []) {
    if (road.type !== 2) continue;
    const section = crossSection(road.props, leftHand);
    const tileLines = road.geometry.map((line) => (section.reversed ? [...line].reverse() : line));
    const lines = tileLines.map((line) => line.map(toScene));
    const sceneRoad: SceneRoad = {
      feature: road,
      tileLines,
      lines,
      width: section.width,
      oneway: section.oneway,
      motor: isMotorRoad(road.props),
      reversed: section.reversed,
    };
    roads.push(sceneRoad);
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li] as Pt[];
      if (line.length < 2) continue;
      let minX = Number.POSITIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      let maxX = Number.NEGATIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      for (let i = 0; i < line.length; i++) {
        const pt = line[i] as Pt;
        if (pt[0] < minX) minX = pt[0];
        if (pt[1] < minY) minY = pt[1];
        if (pt[0] > maxX) maxX = pt[0];
        if (pt[1] > maxY) maxY = pt[1];
      }
      roadLines.push({ road: sceneRoad, line, minX, minY, maxX, maxY });
    }
  }
  const roadGrid = buildRoadGrid(roadLines, size);

  let vertexBuckets: Map<number, InteriorVertex[]> | null = null;
  let hasOutOfRangeVertices = false;
  const ensureVertexIndex = () => {
    if (vertexBuckets !== null) return vertexBuckets;
    vertexBuckets = new Map();
    for (let roadIdx = 0; roadIdx < roads.length; roadIdx++) {
      const road = roads[roadIdx] as SceneRoad;
      if (!road.motor) continue;
      const tileLines = road.tileLines;
      for (let lineIdx = 0; lineIdx < tileLines.length; lineIdx++) {
        const line = tileLines[lineIdx] as Pt[];
        const lastInterior = line.length - 1;
        for (let k = 1; k < lastInterior; k++) {
          const p = line[k] as Pt;
          const x = p[0];
          const y = p[1];
          if (Math.abs(x) > VERTEX_HASH_LIMIT || Math.abs(y) > VERTEX_HASH_LIMIT) {
            hasOutOfRangeVertices = true;
            continue;
          }
          const key =
            (Math.floor(x) + VERTEX_HASH_BIAS) * VERTEX_HASH_STRIDE +
            (Math.floor(y) + VERTEX_HASH_BIAS);
          let bucket = vertexBuckets.get(key);
          if (!bucket) {
            bucket = [];
            vertexBuckets.set(key, bucket);
          }
          bucket.push({ roadIdx, lineIdx, k, x, y });
        }
      }
    }
    return vertexBuckets;
  };

  const findInteriorMotorVertex = (raw: Pt): InteriorVertex | null => {
    const rx = raw[0];
    const ry = raw[1];
    const buckets = ensureVertexIndex();
    if (
      hasOutOfRangeVertices ||
      Math.abs(rx) > VERTEX_HASH_LIMIT ||
      Math.abs(ry) > VERTEX_HASH_LIMIT
    ) {
      for (let roadIdx = 0; roadIdx < roads.length; roadIdx++) {
        const road = roads[roadIdx] as SceneRoad;
        if (!road.motor) continue;
        for (let lineIdx = 0; lineIdx < road.tileLines.length; lineIdx++) {
          const line = road.tileLines[lineIdx] as Pt[];
          const k = line.findIndex(
            (p) =>
              Math.abs(p[0] - rx) <= VERTEX_TOLERANCE_UNITS &&
              Math.abs(p[1] - ry) <= VERTEX_TOLERANCE_UNITS,
          );
          if (k > 0 && k < line.length - 1) {
            const pt = line[k] as Pt;
            return { roadIdx, lineIdx, k, x: pt[0], y: pt[1] };
          }
        }
      }
      return null;
    }

    const bx0 = Math.floor(rx - VERTEX_TOLERANCE_UNITS);
    const bx1 = Math.floor(rx + VERTEX_TOLERANCE_UNITS);
    const by0 = Math.floor(ry - VERTEX_TOLERANCE_UNITS);
    const by1 = Math.floor(ry + VERTEX_TOLERANCE_UNITS);
    let best: InteriorVertex | null = null;
    for (let bx = bx0; bx <= bx1; bx++) {
      const rowKey = (bx + VERTEX_HASH_BIAS) * VERTEX_HASH_STRIDE;
      for (let by = by0; by <= by1; by++) {
        const bucket = buckets.get(rowKey + (by + VERTEX_HASH_BIAS));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const v = bucket[i] as InteriorVertex;
          if (
            best &&
            (v.roadIdx > best.roadIdx ||
              (v.roadIdx === best.roadIdx &&
                (v.lineIdx > best.lineIdx || (v.lineIdx === best.lineIdx && v.k >= best.k))))
          ) {
            continue;
          }
          if (
            Math.abs(v.x - rx) > VERTEX_TOLERANCE_UNITS ||
            Math.abs(v.y - ry) > VERTEX_TOLERANCE_UNITS
          ) {
            continue;
          }
          // Preserve `line.findIndex` semantics: if vertex 0 also matches `raw`,
          // `findIndex` returns 0 and skips this line.
          const first = (roads[v.roadIdx] as SceneRoad).tileLines[v.lineIdx]?.[0];
          if (
            first &&
            Math.abs(first[0] - rx) <= VERTEX_TOLERANCE_UNITS &&
            Math.abs(first[1] - ry) <= VERTEX_TOLERANCE_UNITS
          ) {
            continue;
          }
          best = v;
        }
      }
    }
    return best;
  };

  type NearestRoadHit = {
    d: number;
    point: Pt;
    road: SceneRoad;
    line: Pt[];
    segment: number;
    t: number;
  };

  const nearestRoad = (p: Pt, radius: number, motorOnly: boolean): NearestRoadHit | null => {
    const px = p[0];
    const py = p[1];
    let best: NearestRoadHit | null = null;

    const consider = (
      entry: RoadLineEntry,
      current: NearestRoadHit | null,
    ): NearestRoadHit | null => {
      if (motorOnly && !entry.road.motor) return current;
      const lim = (current ? current.d : radius) + 1e-9;
      if (
        px < entry.minX - lim ||
        px > entry.maxX + lim ||
        py < entry.minY - lim ||
        py > entry.maxY + lim
      ) {
        return current;
      }
      const hit = distanceToPolyline(p, entry.line);
      if (hit.d > radius || (current && hit.d >= current.d)) return current;
      const a = entry.line[hit.segment] as Pt;
      const b = entry.line[hit.segment + 1] as Pt;
      return {
        d: hit.d,
        point: [a[0] + (b[0] - a[0]) * hit.t, a[1] + (b[1] - a[1]) * hit.t],
        road: entry.road,
        line: entry.line,
        segment: hit.segment,
        t: hit.t,
      };
    };

    if (roadGrid && radius <= MAX_ROAD_QUERY_RADIUS_M) {
      const cellIdx = gridCellIndex(roadGrid, px, py);
      const start = roadGrid.offsets[cellIdx] as number;
      const end = roadGrid.offsets[cellIdx + 1] as number;
      const indices = roadGrid.indices;
      for (let k = start; k < end; k++) {
        best = consider(roadLines[indices[k] as number] as RoadLineEntry, best);
      }
    } else {
      for (let i = 0; i < roadLines.length; i++) {
        best = consider(roadLines[i] as RoadLineEntry, best);
      }
    }
    return best;
  };

  for (const tree of street.layers.trees ?? []) {
    const conifer = tree.props.leaf === "needleleaved";
    const kind: ModelKind = conifer ? "conifer" : "broadleaf";
    const mappedHeight = treeHeight(tree.props.height);
    const mappedCrown = treeCrown(tree.props.crown);
    const circ = treeCirc(tree.props.circ);
    if (tree.type === 1) {
      const height =
        mappedHeight ??
        (mappedCrown !== null ? mappedCrown / CROWN_PER_HEIGHT : null) ??
        (circ !== null ? (circ / Math.PI) * TRUNK_TO_HEIGHT : null) ??
        DEFAULT_TREE_HEIGHT_M;
      const crown = mappedCrown ?? CROWN_PER_HEIGHT * height;
      for (const p of tree.geometry.flat()) {
        const h = hash2(p[0], p[1]);
        place(kind, toScene(p), 2 * Math.PI * unit(h, 5), height, crown, h);
      }
    } else if (tree.type === 2) {
      const height = mappedHeight ?? DEFAULT_TREE_HEIGHT_M;
      const crown = mappedCrown ?? CROWN_PER_HEIGHT * height;
      for (const tileLine of tree.geometry) {
        const first = tileLine[0];
        if (!first) continue;
        const line = tileLine.map(toScene);
        const length = polylineLength(line);
        const h = hash2(first[0], first[1]);
        for (let k = 0; k * ROW_SPACING_M <= length; k++) {
          const s = Math.min(
            length,
            Math.max(0, k * ROW_SPACING_M + (unit(h, k) - 0.5) * 2 * ROW_JITTER_M),
          );
          const tk = hash2(h, k);
          place(kind, pointAlong(line, s).point, 2 * Math.PI * unit(tk, 5), height, crown, tk);
        }
      }
    }
  }

  for (const item of street.layers.furniture ?? []) {
    if (item.type !== 1) continue;
    for (let g = 0; g < item.geometry.length; g++) {
      const group = item.geometry[g] as Pt[];
      for (let pi = 0; pi < group.length; pi++) {
        const raw = group[pi] as Pt;
        const at = toScene(raw);
        const h = hash2(raw[0], raw[1]);
        const randomHeading = 2 * Math.PI * unit(h, 5);
        if (item.props.kind === "lamp") {
          if (!inCell(at)) continue;
          const mount = item.props.mount;
          if (mount === "wall" || mount === "suspended") continue;
          const kind: ModelKind = mount === "straight_mast" ? "lamp_lantern" : "lamp_arm";
          const road = nearestRoad(at, LAMP_ROAD_RADIUS_M, true);
          const heading = road
            ? headingAlong([road.point[0] - at[0], road.point[1] - at[1]])
            : randomHeading;
          place(kind, at, heading, LAMP_HEIGHT_M, LAMP_HEIGHT_M, h);
        } else if (item.props.kind === "bench") {
          if (!inCell(at)) continue;
          const road = nearestRoad(at, BENCH_ROAD_RADIUS_M, false);
          if (road && road.d < BENCH_MIN_DISTANCE_M) continue;
          const bearing = direction(item.props.dir);
          const heading =
            bearing !== null
              ? (-bearing * Math.PI) / 180
              : road
                ? headingAlong([at[0] - road.point[0], at[1] - road.point[1]])
                : randomHeading;
          place("bench", at, heading, BENCH_HEIGHT_M, BENCH_HEIGHT_M, h);
        } else if (item.props.kind === "signals") {
          placeSignals(raw, at, h, randomHeading, item.props.sig_dir);
        } else if (item.props.kind === "stop" || item.props.kind === "give_way") {
          const which = stopDirection(item.props.dir, item.props.stop_dir, item.props.stop);
          placeSign(item.props.kind, raw, at, h, which);
        }
      }
    }
  }

  /**
   * A stop or give-way sign on the kerb of the traffic it applies to (spec
   * §8.2). Only a sign on a road's interior vertex has a usable direction: an
   * explicit one, or, when undirected, towards the nearer end of the way (the
   * junction it guards). A sign on a junction node is not drawn.
   */
  /** A tile-unit point outside the tile square, where the tile build clipped a line. */
  function outsideTile([x, y]: Pt): boolean {
    return x < 0 || y < 0 || x > extent || y > extent;
  }

  function placeSign(
    kind: "stop" | "give_way",
    raw: Pt,
    at: Pt,
    h: number,
    which: "forward" | "backward" | "both" | null,
  ) {
    const match = findInteriorMotorVertex(raw);
    if (!match) return;
    const road = roads[match.roadIdx] as SceneRoad;
    const line = road.tileLines[match.lineIdx] as Pt[];
    const scene = road.lines[match.lineIdx] as Pt[];
    const k = match.k;
    const a = scene[k - 1] as Pt;
    const b = scene[k + 1] as Pt;
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const travel: Pt = [(b[0] - a[0]) / length, (b[1] - a[1]) / length];
    const toStart = polylineSegmentLength(scene, 0, k);
    const toEnd = polylineSegmentLength(scene, k, scene.length - 1);
    const startClipped = outsideTile(line[0] as Pt);
    const endClipped = outsideTile(line[line.length - 1] as Pt);
    // The nearer-end rule for undirected signs. A line end outside the tile
    // is where the tile clipped it: the way's real end lies at least that far.
    // Decide only when the nearer end is certain; otherwise draw nothing.
    let nearerEnd: "forward" | "backward" | null = null;
    if (!endClipped && toEnd < toStart) nearerEnd = "forward";
    else if (!startClipped && toStart <= toEnd) nearerEnd = "backward";
    if (which === null && nearerEnd === null) return;
    // The lines already run with traffic on `oneway=-1` roads, so an explicit
    // OSM direction flips there; the nearer-end rule reads the lines directly.
    const flip = { forward: "backward", backward: "forward", both: "both" } as const;
    const direction = which === null ? nearerEnd : road.reversed ? flip[which] : which;
    const right: Pt = [travel[1], -travel[0]];
    const forwardSide: Pt = leftHand ? [-right[0], -right[1]] : right;
    const half = road.width / 2;
    if (direction !== "backward")
      place(
        kind,
        [at[0] + forwardSide[0] * half, at[1] + forwardSide[1] * half],
        headingAlong([-travel[0], -travel[1]]),
        SIGN_HEIGHT_M,
        SIGN_HEIGHT_M,
        h,
      );
    if (!road.oneway && direction !== "forward")
      place(
        kind,
        [at[0] - forwardSide[0] * half, at[1] - forwardSide[1] * half],
        headingAlong(travel),
        SIGN_HEIGHT_M,
        SIGN_HEIGHT_M,
        hash2(h, 1),
      );
  }

  function placeSignals(
    raw: Pt,
    at: Pt,
    h: number,
    randomHeading: number,
    sigDir: TileFeature["props"][string] | undefined,
  ) {
    // The road the node lies on mid-way honours traffic_signals:direction; at a
    // road's end (a junction) the nearest road is used and the direction ignored.
    const match = findInteriorMotorVertex(raw);
    let chosen: { road: SceneRoad; travel: Pt } | null = null;
    if (match) {
      const road = roads[match.roadIdx] as SceneRoad;
      const scene = road.lines[match.lineIdx] as Pt[];
      const a = scene[match.k - 1] as Pt;
      const b = scene[match.k + 1] as Pt;
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
      chosen = { road, travel: [(b[0] - a[0]) / length, (b[1] - a[1]) / length] };
    }
    let honour = chosen !== null;
    if (!chosen) {
      const nearest = nearestRoad(at, SIGNAL_ROAD_RADIUS_M, true);
      if (!nearest) {
        place("signal", at, randomHeading, SIGNAL_HEIGHT_M, SIGNAL_HEIGHT_M, h);
        return;
      }
      const a = nearest.line[nearest.segment] as Pt;
      const b = nearest.line[nearest.segment + 1] as Pt;
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
      chosen = { road: nearest.road, travel: [(b[0] - a[0]) / length, (b[1] - a[1]) / length] };
      honour = false;
    }
    const { road, travel } = chosen;
    const which = honour ? signalDirection(sigDir) : "both";
    // Facing travel, the right edge is (ty, −tx) with y north; forward traffic keeps right
    // unless traffic keeps left.
    const right: Pt = [travel[1], -travel[0]];
    const forwardSide: Pt = leftHand ? [-right[0], -right[1]] : right;
    const half = road.width / 2;
    if (which !== "backward")
      place(
        "signal",
        [at[0] + forwardSide[0] * half, at[1] + forwardSide[1] * half],
        headingAlong([-travel[0], -travel[1]]),
        SIGNAL_HEIGHT_M,
        SIGNAL_HEIGHT_M,
        h,
        at,
      );
    if (!road.oneway && which !== "forward")
      place(
        "signal",
        [at[0] - forwardSide[0] * half, at[1] - forwardSide[1] * half],
        headingAlong(travel),
        SIGNAL_HEIGHT_M,
        SIGNAL_HEIGHT_M,
        hash2(h, 1),
        at,
      );
  }

  const result = writer.finish();
  const signals = result.find((set) => set.kind === "signal");
  if (signals) signals.signalNodes = new Float32Array(signalNodes);
  return result;
}
