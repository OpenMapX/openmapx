import type { DecodedTile, TileFeature } from "./decode";
import { type Pt, ringArea } from "./geometry";
import { hash2, unit } from "./hash";
import { buildUniformGrid, type UniformGrid } from "./spatial-grid";
import { EARTH_CIRCUMFERENCE_M, tileCentreLat } from "./units";

/**
 * Forest planting from the basemap's land cover (spec §5.8) and the shared
 * instance layout for every 3D object.
 */

export type ModelKind =
  "broadleaf" | "conifer" | "lamp_arm" | "lamp_lantern" | "signal" | "bench" | "stop" | "give_way";

/**
 * Floats per instance: x, y (metres east and north of the z16 cell's
 * south-west corner), heading (radians, counter-clockwise; 0 means the model's
 * +y faces north), height (m), crown (m), variant, colour jitter, mapped (1 for
 * an OpenStreetMap object, 0 for a planted tree).
 */
export const INSTANCE_STRIDE = 8;

export interface Instances {
  kind: ModelKind;
  count: number;
  data: Float32Array;
  /** Original road-node x,y per signal pole, in the same cell metres as data. */
  signalNodes?: Float32Array;
}

export const FOREST_SPACING_GROUND_M = 11;
const MAX_JITTER = 0.4;
const ROAD_CLEARANCE_M: Record<string, number> = {
  motorway: 16,
  trunk: 16,
  primary: 12,
  secondary: 9,
  tertiary: 9,
  minor: 5,
  service: 5,
  busway: 5,
  track: 3,
  path: 2,
};
const BUILDING_CLEARANCE_M = 3;
const WATER_CLEARANCE_M = 2;
const SETTLED_LANDUSE = new Set(["residential", "commercial", "industrial", "retail"]);

const GEOM_EPSILON = 1e-9;
const BBOX_PAD = 1e-9;
const GRID_N = 16;
const ROAD_SEG_STRIDE = 11;

/**
 * The world-anchored grid spacing in Mercator metres: 11 m on the ground at
 * the centre of the z10 tile containing the cell, so every z16 cell inside a
 * z10 tile shares one grid.
 */
export function forestSpacing(cellY: number): number {
  const lat = tileCentreLat(10, Math.floor(cellY / 64));
  return FOREST_SPACING_GROUND_M / Math.cos((lat * Math.PI) / 180);
}

export class InstanceWriter {
  private readonly rows = new Map<ModelKind, number[]>();

  push(kind: ModelKind, values: readonly number[]): void {
    let list = this.rows.get(kind);
    if (!list) {
      list = [];
      this.rows.set(kind, list);
    }
    for (let i = 0; i < values.length; i++) list.push(values[i] as number);
  }

  push8(
    kind: ModelKind,
    v0: number,
    v1: number,
    v2: number,
    v3: number,
    v4: number,
    v5: number,
    v6: number,
    v7: number,
  ): void {
    let list = this.rows.get(kind);
    if (!list) {
      list = [];
      this.rows.set(kind, list);
    }
    list.push(v0, v1, v2, v3, v4, v5, v6, v7);
  }

  finish(): Instances[] {
    return [...this.rows].map(([kind, values]) => ({
      kind,
      count: values.length / INSTANCE_STRIDE,
      data: new Float32Array(values),
    }));
  }
}

interface RingSlabs {
  count: number;
  invHeight: number;
  offsets: Int32Array;
  edges: Int32Array;
}

interface IndexedRing {
  points: Pt[];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  slabs: RingSlabs | null;
}

interface IndexedPolygon {
  outer: IndexedRing;
  holes: IndexedRing[];
}

interface IndexedRoadLine {
  line: Pt[];
  clearanceM: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface BasemapForestIndex {
  landcoverRef: TileFeature[] | undefined;
  landcoverLen: number;
  landuseRef: TileFeature[] | undefined;
  landuseLen: number;
  buildingRef: TileFeature[] | undefined;
  buildingLen: number;
  waterRef: TileFeature[] | undefined;
  waterLen: number;
  transportationRef: TileFeature[] | undefined;
  transportationLen: number;
  woods: IndexedPolygon[];
  detailsLoaded: boolean;
  settled: IndexedPolygon[];
  buildings: IndexedPolygon[];
  water: IndexedPolygon[];
  roads: IndexedRoadLine[];
}

const basemapIndexCache = new WeakMap<DecodedTile, BasemapForestIndex>();

function buildRingSlabs(points: Pt[], minY: number, maxY: number): RingSlabs | null {
  const len = points.length;
  const span = maxY - minY;
  if (len <= 12 || !(span > 0)) return null;
  const count = Math.min(64, Math.max(8, len >> 1));
  const invHeight = count / span;
  const counts = new Int32Array(count);
  let totalRefs = 0;

  for (let i = 0, j = len - 1; i < len; j = i++) {
    const ay = (points[i] as Pt)[1];
    const by = (points[j] as Pt)[1];
    if (ay === by) continue;
    const eMinY = Math.min(ay, by);
    const eMaxY = Math.max(ay, by);
    let s0 = Math.floor((eMinY - minY) * invHeight);
    let s1 = Math.floor((eMaxY - minY) * invHeight);
    if (s0 < 0) s0 = 0;
    else if (s0 >= count) s0 = count - 1;
    if (s1 < 0) s1 = 0;
    else if (s1 >= count) s1 = count - 1;
    for (let s = s0; s <= s1; s++) {
      counts[s] = (counts[s] as number) + 1;
      totalRefs++;
    }
  }

  const offsets = new Int32Array(count + 1);
  for (let s = 0; s < count; s++) offsets[s + 1] = (offsets[s] as number) + (counts[s] as number);
  const edges = new Int32Array(totalRefs);
  const writePos = new Int32Array(offsets.subarray(0, count));

  for (let i = 0, j = len - 1; i < len; j = i++) {
    const ay = (points[i] as Pt)[1];
    const by = (points[j] as Pt)[1];
    if (ay === by) continue;
    const eMinY = Math.min(ay, by);
    const eMaxY = Math.max(ay, by);
    let s0 = Math.floor((eMinY - minY) * invHeight);
    let s1 = Math.floor((eMaxY - minY) * invHeight);
    if (s0 < 0) s0 = 0;
    else if (s0 >= count) s0 = count - 1;
    if (s1 < 0) s1 = 0;
    else if (s1 >= count) s1 = count - 1;
    for (let s = s0; s <= s1; s++) {
      const pos = writePos[s] as number;
      edges[pos] = i;
      writePos[s] = pos + 1;
    }
  }

  return { count, invHeight, offsets, edges };
}

function indexRing(points: Pt[]): IndexedRing {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < points.length; i++) {
    const p = points[i] as Pt;
    const x = p[0];
    const y = p[1];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { points, minX, minY, maxX, maxY, slabs: buildRingSlabs(points, minY, maxY) };
}

/** Group MVT rings into polygons: a positive ring starts one, negative rings are its holes. */
function indexPolygons(features: readonly TileFeature[]): IndexedPolygon[] {
  const out: IndexedPolygon[] = [];
  for (let f = 0; f < features.length; f++) {
    const feature = features[f] as TileFeature;
    if (feature.type !== 3) continue;
    let current: IndexedPolygon | null = null;
    for (let r = 0; r < feature.geometry.length; r++) {
      const ring = feature.geometry[r] as Pt[];
      if (ring.length < 3) continue;
      if (ringArea(ring) > 0) {
        current = { outer: indexRing(ring), holes: [] };
        out.push(current);
      } else if (current) {
        current.holes.push(indexRing(ring));
      }
    }
  }
  return out;
}

function indexRoads(features: readonly TileFeature[]): IndexedRoadLine[] {
  const out: IndexedRoadLine[] = [];
  for (let f = 0; f < features.length; f++) {
    const feature = features[f] as TileFeature;
    const clearanceM = ROAD_CLEARANCE_M[String(feature.props.class)];
    if (feature.type !== 2 || clearanceM === undefined) continue;
    for (let g = 0; g < feature.geometry.length; g++) {
      const line = feature.geometry[g] as Pt[];
      if (line.length < 2) continue;
      let minX = Number.POSITIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      let maxX = Number.NEGATIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      for (let i = 0; i < line.length; i++) {
        const p = line[i] as Pt;
        const x = p[0];
        const y = p[1];
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
      out.push({ line, clearanceM, minX, minY, maxX, maxY });
    }
  }
  return out;
}

function getBasemapIndex(basemap: DecodedTile): BasemapForestIndex {
  const layers = basemap.layers;
  const landcover = layers.landcover;
  const landuse = layers.landuse;
  const building = layers.building;
  const water = layers.water;
  const transportation = layers.transportation;
  const cached = basemapIndexCache.get(basemap);
  if (
    cached &&
    cached.landcoverRef === landcover &&
    cached.landcoverLen === (landcover?.length ?? 0) &&
    cached.landuseRef === landuse &&
    cached.landuseLen === (landuse?.length ?? 0) &&
    cached.buildingRef === building &&
    cached.buildingLen === (building?.length ?? 0) &&
    cached.waterRef === water &&
    cached.waterLen === (water?.length ?? 0) &&
    cached.transportationRef === transportation &&
    cached.transportationLen === (transportation?.length ?? 0)
  ) {
    return cached;
  }

  const woodFeatures: TileFeature[] = [];
  if (landcover) {
    for (let i = 0; i < landcover.length; i++) {
      const f = landcover[i] as TileFeature;
      if (f.props.class === "wood") woodFeatures.push(f);
    }
  }
  const index: BasemapForestIndex = {
    landcoverRef: landcover,
    landcoverLen: landcover?.length ?? 0,
    landuseRef: landuse,
    landuseLen: landuse?.length ?? 0,
    buildingRef: building,
    buildingLen: building?.length ?? 0,
    waterRef: water,
    waterLen: water?.length ?? 0,
    transportationRef: transportation,
    transportationLen: transportation?.length ?? 0,
    woods: indexPolygons(woodFeatures),
    detailsLoaded: false,
    settled: [],
    buildings: [],
    water: [],
    roads: [],
  };
  basemapIndexCache.set(basemap, index);
  return index;
}

function ensureIndexDetails(index: BasemapForestIndex): void {
  if (index.detailsLoaded) return;
  index.detailsLoaded = true;
  if (index.landuseRef) {
    const settledFeatures: TileFeature[] = [];
    for (let i = 0; i < index.landuseRef.length; i++) {
      const f = index.landuseRef[i] as TileFeature;
      if (SETTLED_LANDUSE.has(String(f.props.class))) settledFeatures.push(f);
    }
    index.settled = indexPolygons(settledFeatures);
  }
  if (index.buildingRef) index.buildings = indexPolygons(index.buildingRef);
  if (index.waterRef) index.water = indexPolygons(index.waterRef);
  if (index.transportationRef) index.roads = indexRoads(index.transportationRef);
}

function inIndexedRing(px: number, py: number, ring: IndexedRing): boolean {
  if (py < ring.minY || py >= ring.maxY || px < ring.minX - BBOX_PAD || px > ring.maxX + BBOX_PAD) {
    return false;
  }
  const points = ring.points;
  const len = points.length;
  let inside = false;
  const slabs = ring.slabs;
  if (slabs) {
    let s = Math.floor((py - ring.minY) * slabs.invHeight);
    if (s < 0) s = 0;
    else if (s >= slabs.count) s = slabs.count - 1;
    const start = slabs.offsets[s] as number;
    const end = slabs.offsets[s + 1] as number;
    const edges = slabs.edges;
    for (let k = start; k < end; k++) {
      const i = edges[k] as number;
      const a = points[i] as Pt;
      const b = points[i === 0 ? len - 1 : i - 1] as Pt;
      if (a[1] > py !== b[1] > py && px < ((b[0] - a[0]) * (py - a[1])) / (b[1] - a[1]) + a[0]) {
        inside = !inside;
      }
    }
    return inside;
  }
  for (let i = 0, j = len - 1; i < len; j = i++) {
    const a = points[i] as Pt;
    const b = points[j] as Pt;
    if (a[1] > py !== b[1] > py && px < ((b[0] - a[0]) * (py - a[1])) / (b[1] - a[1]) + a[0]) {
      inside = !inside;
    }
  }
  return inside;
}

function pointInIndexedPolygon(px: number, py: number, polygon: IndexedPolygon): boolean {
  if (!inIndexedRing(px, py, polygon.outer)) return false;
  const holes = polygon.holes;
  for (let i = 0; i < holes.length; i++) {
    if (inIndexedRing(px, py, holes[i] as IndexedRing)) return false;
  }
  return true;
}

/**
 * Exact equivalent of `distanceToPolyline([px, py], [...ring, ring[0]]).d < margin`,
 * without allocating a closed copy of `ring`. Uses squared-distance fast path and
 * falls back to `Math.hypot` near the boundary for bit-for-bit float parity.
 */
function withinDistanceToClosedRing(
  px: number,
  py: number,
  ring: readonly Pt[],
  margin: number,
  marginSq: number,
): boolean {
  const len = ring.length;
  const edgeMargin = margin * (1 + 1e-12) + 1e-12;
  const tol = 1e-12 * Math.max(1, marginSq);
  const loSq = marginSq - tol;
  const hiSq = marginSq + tol;
  for (let i = 0; i < len; i++) {
    const a = ring[i] as Pt;
    const b = ring[i + 1 < len ? i + 1 : 0] as Pt;
    const ax = a[0];
    const ay = a[1];
    const bx = b[0];
    const by = b[1];
    const eMinX = Math.min(ax, bx);
    const eMaxX = Math.max(ax, bx);
    if (px < eMinX - edgeMargin || px > eMaxX + edgeMargin) continue;
    const eMinY = Math.min(ay, by);
    const eMaxY = Math.max(ay, by);
    if (py < eMinY - edgeMargin || py > eMaxY + edgeMargin) continue;
    const dx = bx - ax;
    const dy = by - ay;
    const lengthSq = dx * dx + dy * dy;
    let t = 0;
    if (lengthSq >= GEOM_EPSILON) {
      t = ((px - ax) * dx + (py - ay) * dy) / lengthSq;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
    }
    const ex = px - (ax + dx * t);
    const ey = py - (ay + dy * t);
    const distSq = ex * ex + ey * ey;
    if (distSq < loSq) return true;
    if (distSq <= hiSq && Math.hypot(ex, ey) < margin) return true;
  }
  return false;
}

function buildPolygonGrid(
  list: readonly IndexedPolygon[],
  margin: number,
  cellX0: number,
  cellY0: number,
  cellX1: number,
  cellY1: number,
): UniformGrid | null {
  if (list.length <= 2) return null;
  const pad = margin + BBOX_PAD;
  const boxes = new Float64Array(list.length * 4);
  for (let i = 0; i < list.length; i++) {
    const o = (list[i] as IndexedPolygon).outer;
    const base = i * 4;
    boxes[base] = o.minX - pad;
    boxes[base + 1] = o.minY - pad;
    boxes[base + 2] = o.maxX + pad;
    boxes[base + 3] = o.maxY + pad;
  }
  return buildUniformGrid(boxes, list.length, cellX0, cellY0, cellX1, cellY1, GRID_N);
}

function buildRoadSegGrid(
  segData: Float64Array,
  segCount: number,
  cellX0: number,
  cellY0: number,
  cellX1: number,
  cellY1: number,
): UniformGrid | null {
  if (segCount <= 4) return null;
  const boxes = new Float64Array(segCount * 4);
  for (let i = 0; i < segCount; i++) {
    const segBase = i * ROAD_SEG_STRIDE;
    const boxBase = i * 4;
    boxes[boxBase] = segData[segBase + 7] as number;
    boxes[boxBase + 1] = segData[segBase + 8] as number;
    boxes[boxBase + 2] = segData[segBase + 9] as number;
    boxes[boxBase + 3] = segData[segBase + 10] as number;
  }
  return buildUniformGrid(boxes, segCount, cellX0, cellY0, cellX1, cellY1, GRID_N);
}

function pointNearRoadSeg(px: number, py: number, segData: Float64Array, base: number): boolean {
  if (
    px < (segData[base + 7] as number) ||
    py < (segData[base + 8] as number) ||
    px > (segData[base + 9] as number) ||
    py > (segData[base + 10] as number)
  ) {
    return false;
  }
  const ax = segData[base] as number;
  const ay = segData[base + 1] as number;
  const dx = segData[base + 2] as number;
  const dy = segData[base + 3] as number;
  const lengthSq = segData[base + 4] as number;
  const radius = segData[base + 5] as number;
  const radiusSq = segData[base + 6] as number;
  let t = 0;
  if (lengthSq >= GEOM_EPSILON) {
    t = ((px - ax) * dx + (py - ay) * dy) / lengthSq;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
  }
  const ex = px - (ax + dx * t);
  const ey = py - (ay + dy * t);
  const distSq = ex * ex + ey * ey;
  const tol = 1e-12 * Math.max(1, radiusSq);
  if (distSq < radiusSq - tol) return true;
  return distSq <= radiusSq + tol && Math.hypot(ex, ey) < radius;
}

function blockedByPolygons(
  px: number,
  py: number,
  cellIdx: number,
  list: readonly IndexedPolygon[],
  grid: UniformGrid | null,
  margin: number,
  marginSq: number,
): boolean {
  if (list.length === 0) return false;
  if (grid) {
    const start = grid.offsets[cellIdx] as number;
    const end = grid.offsets[cellIdx + 1] as number;
    const indices = grid.indices;
    for (let k = start; k < end; k++) {
      const polygon = list[indices[k] as number] as IndexedPolygon;
      const o = polygon.outer;
      if (
        o.minX - margin <= px &&
        o.maxX + margin >= px &&
        o.minY - margin <= py &&
        o.maxY + margin >= py &&
        (pointInIndexedPolygon(px, py, polygon) ||
          (margin > 0 && withinDistanceToClosedRing(px, py, o.points, margin, marginSq)))
      ) {
        return true;
      }
    }
    return false;
  }
  for (let i = 0; i < list.length; i++) {
    const polygon = list[i] as IndexedPolygon;
    const o = polygon.outer;
    if (
      o.minX - margin <= px &&
      o.maxX + margin >= px &&
      o.minY - margin <= py &&
      o.maxY + margin >= py &&
      (pointInIndexedPolygon(px, py, polygon) ||
        (margin > 0 && withinDistanceToClosedRing(px, py, o.points, margin, marginSq)))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Plant a z16 cell's forest: a jittered grid kept inside wood polygons and
 * clear of roads, buildings, water and settled land. `basemap` is the basemap
 * tile `basemapTile` that contains the cell.
 */
export function plantForest(
  basemap: DecodedTile,
  basemapTile: { z: number; x: number; y: number },
  cell: { x: number; y: number },
): Instances[] {
  const extent = basemap.extent;
  const scale = 2 ** (16 - basemapTile.z);
  const lat = tileCentreLat(16, cell.y);
  const cellMetres = (EARTH_CIRCUMFERENCE_M * Math.cos((lat * Math.PI) / 180)) / 2 ** 16;
  const metresPerUnit = (cellMetres * scale) / extent;
  const cellUnits = extent / scale;
  const cellX0 = (cell.x - basemapTile.x * scale) * cellUnits;
  const cellY0 = (cell.y - basemapTile.y * scale) * cellUnits;
  const cellX1 = cellX0 + cellUnits;
  const cellY1 = cellY0 + cellUnits;

  const index = getBasemapIndex(basemap);
  const woods: IndexedPolygon[] = [];
  for (let i = 0; i < index.woods.length; i++) {
    const p = index.woods[i] as IndexedPolygon;
    const o = p.outer;
    if (o.minX <= cellX1 && o.maxX >= cellX0 && o.minY <= cellY1 && o.maxY >= cellY0) {
      woods.push(p);
    }
  }
  if (woods.length === 0) return [];

  ensureIndexDetails(index);

  const settled: IndexedPolygon[] = [];
  for (let i = 0; i < index.settled.length; i++) {
    const p = index.settled[i] as IndexedPolygon;
    const o = p.outer;
    if (o.minX <= cellX1 && o.maxX >= cellX0 && o.minY <= cellY1 && o.maxY >= cellY0) {
      settled.push(p);
    }
  }

  const buildingMargin = BUILDING_CLEARANCE_M / metresPerUnit;
  const buildingMarginSq = buildingMargin * buildingMargin;
  const buildings: IndexedPolygon[] = [];
  for (let i = 0; i < index.buildings.length; i++) {
    const p = index.buildings[i] as IndexedPolygon;
    const o = p.outer;
    if (
      o.minX - buildingMargin <= cellX1 &&
      o.maxX + buildingMargin >= cellX0 &&
      o.minY - buildingMargin <= cellY1 &&
      o.maxY + buildingMargin >= cellY0
    ) {
      buildings.push(p);
    }
  }

  const waterMargin = WATER_CLEARANCE_M / metresPerUnit;
  const waterMarginSq = waterMargin * waterMargin;
  const water: IndexedPolygon[] = [];
  for (let i = 0; i < index.water.length; i++) {
    const p = index.water[i] as IndexedPolygon;
    const o = p.outer;
    if (
      o.minX - waterMargin <= cellX1 &&
      o.maxX + waterMargin >= cellX0 &&
      o.minY - waterMargin <= cellY1 &&
      o.maxY + waterMargin >= cellY0
    ) {
      water.push(p);
    }
  }

  // Collect road segments whose inflated bounding boxes overlap the cell.
  const segBuf: number[] = [];
  for (let i = 0; i < index.roads.length; i++) {
    const road = index.roads[i] as IndexedRoadLine;
    const radius = road.clearanceM / metresPerUnit;
    if (
      road.minX - radius > cellX1 ||
      road.maxX + radius < cellX0 ||
      road.minY - radius > cellY1 ||
      road.maxY + radius < cellY0
    ) {
      continue;
    }
    const radiusSq = radius * radius;
    const segPad = radius * (1 + 1e-12) + 1e-12;
    const line = road.line;
    for (let s = 1; s < line.length; s++) {
      const a = line[s - 1] as Pt;
      const b = line[s] as Pt;
      const ax = a[0];
      const ay = a[1];
      const bx = b[0];
      const by = b[1];
      const minX = Math.min(ax, bx) - segPad;
      const maxX = Math.max(ax, bx) + segPad;
      if (minX > cellX1 || maxX < cellX0) continue;
      const minY = Math.min(ay, by) - segPad;
      const maxY = Math.max(ay, by) + segPad;
      if (minY > cellY1 || maxY < cellY0) continue;
      const dx = bx - ax;
      const dy = by - ay;
      segBuf.push(ax, ay, dx, dy, dx * dx + dy * dy, radius, radiusSq, minX, minY, maxX, maxY);
    }
  }
  const roadSegCount = segBuf.length / ROAD_SEG_STRIDE;
  const roadSegData = roadSegCount > 0 ? Float64Array.from(segBuf) : null;

  const invCellSpan = GRID_N / cellUnits;
  const woodGrid = buildPolygonGrid(woods, 0, cellX0, cellY0, cellX1, cellY1);
  const settledGrid = buildPolygonGrid(settled, 0, cellX0, cellY0, cellX1, cellY1);
  const buildingGrid = buildPolygonGrid(buildings, buildingMargin, cellX0, cellY0, cellX1, cellY1);
  const waterGrid = buildPolygonGrid(water, waterMargin, cellX0, cellY0, cellX1, cellY1);
  const roadSegGrid = roadSegData
    ? buildRoadSegGrid(roadSegData, roadSegCount, cellX0, cellY0, cellX1, cellY1)
    : null;

  const spacing = forestSpacing(cell.y) / EARTH_CIRCUMFERENCE_M;
  const n = 2 ** 16;
  const west = cell.x / n;
  const east = (cell.x + 1) / n;
  const north = cell.y / n;
  const south = (cell.y + 1) / n;
  const reach = MAX_JITTER * spacing;
  const coniferShare = lat > 55 ? 0.6 : 0.3;
  const writer = new InstanceWriter();

  const iStart = Math.floor((west - reach) / spacing);
  const iEnd = Math.floor((east + reach) / spacing);
  const jStart = Math.floor((north - reach) / spacing);
  const jEnd = Math.floor((south + reach) / spacing);

  for (let i = iStart; i <= iEnd; i++) {
    for (let j = jStart; j <= jEnd; j++) {
      const h = hash2(i, j);
      const wx = (i + 0.5 + (unit(h, 0) - 0.5) * 2 * MAX_JITTER) * spacing;
      const wy = (j + 0.5 + (unit(h, 1) - 0.5) * 2 * MAX_JITTER) * spacing;
      if (wx < west || wx >= east || wy < north || wy >= south) continue;
      const px = cellX0 + (wx - west) * n * cellUnits;
      const py = cellY0 + (wy - north) * n * cellUnits;
      let gx = Math.floor((px - cellX0) * invCellSpan);
      let gy = Math.floor((py - cellY0) * invCellSpan);
      if (gx < 0) gx = 0;
      else if (gx >= GRID_N) gx = GRID_N - 1;
      if (gy < 0) gy = 0;
      else if (gy >= GRID_N) gy = GRID_N - 1;
      const cellIdx = gy * GRID_N + gx;

      let inWood = false;
      if (woodGrid) {
        const start = woodGrid.offsets[cellIdx] as number;
        const end = woodGrid.offsets[cellIdx + 1] as number;
        for (let k = start; k < end; k++) {
          const w = woods[woodGrid.indices[k] as number] as IndexedPolygon;
          const o = w.outer;
          if (
            o.minX <= px &&
            o.maxX >= px &&
            o.minY <= py &&
            o.maxY >= py &&
            pointInIndexedPolygon(px, py, w)
          ) {
            inWood = true;
            break;
          }
        }
      } else {
        for (let k = 0; k < woods.length; k++) {
          const w = woods[k] as IndexedPolygon;
          const o = w.outer;
          if (
            o.minX <= px &&
            o.maxX >= px &&
            o.minY <= py &&
            o.maxY >= py &&
            pointInIndexedPolygon(px, py, w)
          ) {
            inWood = true;
            break;
          }
        }
      }
      if (!inWood) continue;

      if (
        blockedByPolygons(px, py, cellIdx, settled, settledGrid, 0, 0) ||
        blockedByPolygons(
          px,
          py,
          cellIdx,
          buildings,
          buildingGrid,
          buildingMargin,
          buildingMarginSq,
        ) ||
        blockedByPolygons(px, py, cellIdx, water, waterGrid, waterMargin, waterMarginSq)
      ) {
        continue;
      }

      if (roadSegData) {
        let nearRoad = false;
        if (roadSegGrid) {
          const start = roadSegGrid.offsets[cellIdx] as number;
          const end = roadSegGrid.offsets[cellIdx + 1] as number;
          for (let k = start; k < end; k++) {
            if (
              pointNearRoadSeg(
                px,
                py,
                roadSegData,
                (roadSegGrid.indices[k] as number) * ROAD_SEG_STRIDE,
              )
            ) {
              nearRoad = true;
              break;
            }
          }
        } else {
          for (let k = 0; k < roadSegCount; k++) {
            if (pointNearRoadSeg(px, py, roadSegData, k * ROAD_SEG_STRIDE)) {
              nearRoad = true;
              break;
            }
          }
        }
        if (nearRoad) continue;
      }

      const height = 14 + 10 * unit(h, 3);
      writer.push8(
        unit(h, 2) < coniferShare ? "conifer" : "broadleaf",
        (wx - west) * n * cellMetres,
        (south - wy) * n * cellMetres,
        2 * Math.PI * unit(h, 5),
        height,
        height * (0.45 + 0.15 * unit(h, 4)),
        Math.floor(unit(h, 7) * 4),
        (unit(h, 6) - 0.5) * 0.12,
        0,
      );
    }
  }
  return writer.finish();
}
