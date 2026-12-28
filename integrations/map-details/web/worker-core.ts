import { type Feature, fromVectorTileJs, GeoJSONWrapper } from "@maplibre/vt-pbf";
import type { ManeuverLane } from "@openmapx/core";
import { turnArrows } from "./derive/arrows";
import { crossingPaint } from "./derive/crossings";
import { type DecodedTile, decodeLayers } from "./derive/decode";
import { isLeftHandTraffic } from "./derive/driving-side";
import { type Instances, plantForest } from "./derive/forest";
import { clipRingToSquare, type Pt, type Ring, ringArea } from "./derive/geometry";
import { type LaneHighlightAnswer, laneHighlight } from "./derive/lane-highlight";
import { junctionCuts, lanePaint } from "./derive/lanes";
import { streetObjects } from "./derive/objects";
import { pitchPaint } from "./derive/pitches";
import { railPaint } from "./derive/rails";
import { crossSection, type PaintPolygon, roadSurfaces } from "./derive/roads";
import { metresPerUnit } from "./derive/units";
import { LRU } from "./lru";
import { CELL_CACHE_SIZE } from "./selection";
import { TileQueue } from "./tile-queue";

/**
 * Everything the map-details worker does, testable without a worker: fetch
 * and cache tiles, derive paint and objects, encode paint tiles. Runs in the
 * worker, or inline where workers are unavailable.
 */

export type WorkerRequest =
  | { id: number; kind: "paint"; z: number; x: number; y: number; streetTemplate: string }
  | {
      id: number;
      kind: "objects";
      cellX: number;
      cellY: number;
      streetTemplate: string | null;
      basemapTemplates: string[];
      basemapMaxzoom: number;
    }
  | {
      id: number;
      kind: "lane-highlight";
      streetTemplate: string;
      wayId: number;
      /** Route geometry before the maneuver, in travel order; its last point is the maneuver. */
      approach: [number, number][];
      engineLanes: ManeuverLane[];
      recommended: number[];
      classes: ("urban" | "motorway")[];
    }
  | { id: number; kind: "cancel"; target: number };

export type WorkerResponse =
  | { id: number; kind: "paint"; bytes: ArrayBuffer | null }
  | { id: number; kind: "objects"; instances: Instances[]; partial?: boolean }
  | { id: number; kind: "lane-highlight"; answer: LaneHighlightAnswer }
  | { id: number; error: string };

export interface WorkerCore {
  /** Answer a request; a cancel request answers null. */
  handle(
    request: WorkerRequest,
  ): Promise<{ response: WorkerResponse; transfer: Transferable[] } | null>;
}

const STREET_LAYERS = ["roads", "rails", "crossings", "trees", "furniture", "pitches"];
const BASEMAP_LAYERS = ["landcover", "landuse", "transportation", "building", "water"];
const PAINT_EXTENT = 8192;
const PAINT_MARGIN_UNITS = 32;
/** The street tileset's roads buffer: 32 px of a 256 px tile. */
const ROAD_BUFFER_FRACTION = 32 / 256;

function expand(template: string, z: number, x: number, y: number): string {
  return template.replace("{z}", String(z)).replace("{x}", String(x)).replace("{y}", String(y));
}

/** The z16 tile a point lies in. */
function z16Cell(lng: number, lat: number): { x: number; y: number } {
  const n = 2 ** 16;
  const s = Math.sin((Math.max(Math.min(lat, 85.0511), -85.0511) * Math.PI) / 180);
  return {
    x: Math.floor(((lng + 180) / 360) * n),
    y: Math.floor((0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n),
  };
}

/** Sample spacing along the approach when collecting tiles, metres. */
const APPROACH_SAMPLE_M = 2;

/** The approach's vertices plus points every 2 m along each segment. */
function approachSamples(approach: readonly [number, number][]): [number, number][] {
  const samples: [number, number][] = [];
  approach.forEach((point, i) => {
    const previous = approach[i - 1];
    if (previous) {
      const cos = Math.cos((point[1] * Math.PI) / 180);
      const metres = Math.hypot(
        (point[0] - previous[0]) * 111_320 * cos,
        (point[1] - previous[1]) * 111_320,
      );
      const steps = Math.floor(metres / APPROACH_SAMPLE_M);
      for (let s = 1; s < steps; s++) {
        const t = s / steps;
        samples.push([
          previous[0] + (point[0] - previous[0]) * t,
          previous[1] + (point[1] - previous[1]) * t,
        ]);
      }
    }
    samples.push(point);
  });
  return samples;
}

function tileCentre(z: number, x: number, y: number): [number, number] {
  const n = 2 ** z;
  const lng = ((x + 0.5) / n) * 360 - 180;
  const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 0.5)) / n))) * 180) / Math.PI;
  return [lng, lat];
}

/**
 * Encode paint polygons into a vector tile with one layer `paint`. `origin`
 * is the tile's top-left corner and `unitMetres` the size of one tile unit,
 * both in the polygons' metre frame. Every ring is written as an outer ring.
 */
export function encodePaintTile(
  polygons: PaintPolygon[],
  origin: Pt,
  unitMetres: number,
  extent = PAINT_EXTENT,
): Uint8Array {
  const features: Feature[] = [];
  for (const polygon of polygons) {
    const geometry: Pt[][] = [];
    for (const ring of polygon.rings) {
      const units: Pt[] = [];
      for (const [x, y] of ring) {
        const p: Pt = [
          Math.round((x - origin[0]) / unitMetres),
          Math.round((y - origin[1]) / unitMetres),
        ];
        const last = units[units.length - 1];
        if (!last || last[0] !== p[0] || last[1] !== p[1]) units.push(p);
      }
      if (units.length < 3) continue;
      const area = ringArea(units);
      if (area === 0) continue;
      if (area < 0) units.reverse();
      units.push(units[0] as Pt);
      geometry.push(units);
    }
    if (geometry.length > 0)
      features.push({
        type: 3,
        tags: { kind: polygon.kind, layer: polygon.layer },
        geometry,
      } as unknown as Feature);
  }
  const layer = new GeoJSONWrapper(features, { version: 2, extent });
  layer.name = "paint";
  return fromVectorTileJs({ layers: { paint: layer } });
}

/** All paint of a z16 street tile, in metres from its top-left corner. */
function derivePaint(tile: DecodedTile, x: number, y: number): PaintPolygon[] {
  const mpu = metresPerUnit(16, y, tile.extent);
  const [lng, lat] = tileCentre(16, x, y);
  const leftHand = isLeftHandTraffic(lng, lat);
  const roads = tile.layers.roads ?? [];
  const sections = roads.map((road) => crossSection(road.props, leftHand));
  const cuts = junctionCuts(roads, sections, mpu);
  const size = tile.extent * mpu;
  const buffered = { min: -size * ROAD_BUFFER_FRACTION, max: size * (1 + ROAD_BUFFER_FRACTION) };
  const all = [
    ...roadSurfaces(roads, mpu, leftHand),
    ...railPaint(tile.layers.rails ?? [], roads, mpu),
    ...lanePaint(roads, sections, cuts, mpu),
    ...turnArrows(roads, sections, cuts, mpu, buffered),
    ...crossingPaint(tile.layers.crossings ?? [], roads, sections, mpu),
    ...pitchPaint(tile.layers.pitches ?? [], mpu),
  ];
  // One feature per kind and layer keeps the encoded tile small.
  const merged = new Map<string, PaintPolygon>();
  for (const polygon of all) {
    const key = `${polygon.kind}|${polygon.layer}`;
    const existing = merged.get(key);
    if (existing) existing.rings.push(...polygon.rings);
    else merged.set(key, { ...polygon, rings: [...polygon.rings] });
  }
  return [...merged.values()];
}

interface IndexedPaintPolygon {
  polygon: PaintPolygon;
  ringBoxes: Float64Array;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

const CLIP_EPSILON = 1e-9;
const CLIP_BBOX_PAD = 1e-7;

function indexPaintPolygons(polygons: PaintPolygon[]): IndexedPaintPolygon[] {
  const out: IndexedPaintPolygon[] = [];
  for (let p = 0; p < polygons.length; p++) {
    const polygon = polygons[p] as PaintPolygon;
    const rings = polygon.rings;
    const ringBoxes = new Float64Array(rings.length * 4);
    let pMinX = Number.POSITIVE_INFINITY;
    let pMinY = Number.POSITIVE_INFINITY;
    let pMaxX = Number.NEGATIVE_INFINITY;
    let pMaxY = Number.NEGATIVE_INFINITY;
    for (let r = 0; r < rings.length; r++) {
      const ring = rings[r] as Ring;
      let minX = Number.POSITIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      let maxX = Number.NEGATIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      for (let i = 0; i < ring.length; i++) {
        const pt = ring[i] as Pt;
        if (pt[0] < minX) minX = pt[0];
        if (pt[1] < minY) minY = pt[1];
        if (pt[0] > maxX) maxX = pt[0];
        if (pt[1] > maxY) maxY = pt[1];
      }
      const base = r * 4;
      ringBoxes[base] = minX;
      ringBoxes[base + 1] = minY;
      ringBoxes[base + 2] = maxX;
      ringBoxes[base + 3] = maxY;
      if (minX < pMinX) pMinX = minX;
      if (minY < pMinY) pMinY = minY;
      if (maxX > pMaxX) pMaxX = maxX;
      if (maxY > pMaxY) pMaxY = maxY;
    }
    out.push({ polygon, ringBoxes, minX: pMinX, minY: pMinY, maxX: pMaxX, maxY: pMaxY });
  }
  return out;
}

function mergeInstances(sets: Instances[]): Instances[] {
  const byKind = new Map<string, Instances[]>();
  for (let i = 0; i < sets.length; i++) {
    const set = sets[i] as Instances;
    let group = byKind.get(set.kind);
    if (!group) {
      group = [];
      byKind.set(set.kind, group);
    }
    group.push(set);
  }
  return [...byKind.values()].map((group) => {
    if (group.length === 1) return group[0] as Instances;
    const data = new Float32Array(group.reduce((sum, set) => sum + set.data.length, 0));
    let offset = 0;
    for (const set of group) {
      data.set(set.data, offset);
      offset += set.data.length;
    }
    return {
      kind: (group[0] as Instances).kind,
      count: group.reduce((sum, set) => sum + set.count, 0),
      data,
    };
  });
}

export function createWorkerCore(fetchImpl: typeof fetch): WorkerCore {
  const downloads = new TileQueue(fetchImpl);
  const bytes = new LRU<string, Uint8Array | null>(160);
  const decoded = new LRU<string, DecodedTile>(48);
  const paint16 = new LRU<string, IndexedPaintPolygon[] | null>(64);
  const cells = new LRU<string, Instances[]>(CELL_CACHE_SIZE);
  const active = new Map<number, AbortController>();

  const decodedTile = async (
    url: string,
    layers: string[],
    signal: AbortSignal,
    lane = false,
  ): Promise<DecodedTile | null> => {
    const key = `${url}|${layers.join(",")}`;
    const hit = decoded.get(key);
    if (hit) return hit;
    const cached = bytes.get(url);
    const data = cached === undefined ? await downloads.read(url, signal, lane) : cached;
    signal.throwIfAborted();
    // A co-consumer may have decoded the same download in the meantime.
    const tile = data && (decoded.get(key) ?? decodeLayers(data, layers));
    if (tile) decoded.set(key, tile);
    bytes.set(url, data);
    return tile;
  };

  const paintOf = async (template: string, x: number, y: number, signal: AbortSignal) => {
    const key = `${template}|${x}|${y}`;
    const cached = paint16.get(key);
    if (cached !== undefined) return cached;
    const tile = await decodedTile(expand(template, 16, x, y), STREET_LAYERS, signal);
    signal.throwIfAborted();
    const polygons = tile && (paint16.get(key) ?? indexPaintPolygons(derivePaint(tile, x, y)));
    paint16.set(key, polygons);
    return polygons;
  };

  const objectsOf = async (
    request: Extract<WorkerRequest, { kind: "objects" }>,
    signal: AbortSignal,
  ) => {
    const key = [
      request.cellX,
      request.cellY,
      request.streetTemplate ?? "",
      request.basemapTemplates.join(" "),
      request.basemapMaxzoom,
    ].join("|");
    const cached = cells.get(key);
    if (cached) return { instances: cached, partial: false };
    const cell = { x: request.cellX, y: request.cellY };
    // Forests and street objects come from different servers: one failing must not hide the other.
    const forest = async (): Promise<Instances[]> => {
      const z = Math.max(0, Math.min(16, Math.floor(request.basemapMaxzoom)));
      const shift = 2 ** (16 - z);
      const bx = Math.floor(cell.x / shift);
      const by = Math.floor(cell.y / shift);
      const template = request.basemapTemplates[
        (bx + by) % request.basemapTemplates.length
      ] as string;
      const basemap = await decodedTile(expand(template, z, bx, by), BASEMAP_LAYERS, signal);
      signal.throwIfAborted();
      return basemap ? plantForest(basemap, { z, x: bx, y: by }, cell) : [];
    };
    const street = async (template: string): Promise<Instances[]> => {
      const tile = await decodedTile(expand(template, 16, cell.x, cell.y), STREET_LAYERS, signal);
      signal.throwIfAborted();
      const [lng, lat] = tileCentre(16, cell.x, cell.y);
      return tile ? streetObjects(tile, cell, isLeftHandTraffic(lng, lat)) : [];
    };
    // A disabled source cannot turn a failed request into an empty success.
    const sources: Promise<Instances[]>[] = [];
    if (request.basemapTemplates.length) sources.push(forest());
    if (request.streetTemplate) sources.push(street(request.streetTemplate));
    const parts = await Promise.allSettled(sources);
    signal.throwIfAborted();
    const failed = parts.filter((part) => part.status === "rejected");
    if (failed[0] && failed.length === parts.length) throw failed[0].reason;
    // A partial cell is drawn but not kept, so the failed part is asked for again later.
    const instances = mergeInstances(
      parts.flatMap((part) => (part.status === "fulfilled" ? part.value : [])),
    );
    if (!failed.length) cells.set(key, instances);
    return { instances, partial: failed.length > 0 };
  };

  return {
    async handle(request) {
      if (request.kind === "cancel") {
        active.get(request.target)?.abort();
        return null;
      }
      const { id } = request;
      const controller = new AbortController();
      const { signal } = controller;
      active.set(id, controller);
      try {
        if (request.kind === "paint") {
          const f = 2 ** (request.z - 16);
          const x16 = Math.floor(request.x / f);
          const y16 = Math.floor(request.y / f);
          const polygons = await paintOf(request.streetTemplate, x16, y16, signal);
          signal.throwIfAborted();
          if (!polygons) return { response: { id, kind: "paint", bytes: null }, transfer: [] };
          // Metres per z16 tile (one unit of a one-unit tile), then per requested tile.
          const size = metresPerUnit(16, y16, 1) / f;
          const ox = (request.x - x16 * f) * size;
          const oy = (request.y - y16 * f) * size;
          const unitMetres = size / PAINT_EXTENT;
          const margin = PAINT_MARGIN_UNITS * unitMetres;
          const clipMinX = ox - margin;
          const clipMaxX = ox + size + margin;
          const clipMinY = oy - margin;
          const clipMaxY = oy + size + margin;
          const rejectMinX = clipMinX - CLIP_BBOX_PAD;
          const rejectMaxX = clipMaxX + CLIP_BBOX_PAD;
          const rejectMinY = clipMinY - CLIP_BBOX_PAD;
          const rejectMaxY = clipMaxY + CLIP_BBOX_PAD;
          const acceptMinX = clipMinX + CLIP_BBOX_PAD;
          const acceptMaxX = clipMaxX - CLIP_BBOX_PAD;
          const acceptMinY = clipMinY + CLIP_BBOX_PAD;
          const acceptMaxY = clipMaxY - CLIP_BBOX_PAD;
          const localMin = -margin;
          const localMax = size + margin;

          const clipped: PaintPolygon[] = [];
          for (let p = 0; p < polygons.length; p++) {
            const indexed = polygons[p] as IndexedPaintPolygon;
            if (
              indexed.maxX < rejectMinX ||
              indexed.minX > rejectMaxX ||
              indexed.maxY < rejectMinY ||
              indexed.minY > rejectMaxY
            ) {
              continue;
            }
            const sourceRings = indexed.polygon.rings;
            const boxes = indexed.ringBoxes;
            const outRings: Ring[] = [];
            for (let r = 0; r < sourceRings.length; r++) {
              const base = r * 4;
              const rMinX = boxes[base] as number;
              const rMinY = boxes[base + 1] as number;
              const rMaxX = boxes[base + 2] as number;
              const rMaxY = boxes[base + 3] as number;
              if (
                rMaxX < rejectMinX ||
                rMinX > rejectMaxX ||
                rMaxY < rejectMinY ||
                rMinY > rejectMaxY
              ) {
                continue;
              }
              const ring = sourceRings[r] as Ring;
              const localRing: Ring = new Array(ring.length);
              for (let i = 0; i < ring.length; i++) {
                const pt = ring[i] as Pt;
                localRing[i] = [pt[0] - ox, pt[1] - oy];
              }
              if (
                rMinX >= acceptMinX &&
                rMaxX <= acceptMaxX &&
                rMinY >= acceptMinY &&
                rMaxY <= acceptMaxY
              ) {
                if (localRing.length >= 3 && Math.abs(ringArea(localRing)) > CLIP_EPSILON) {
                  outRings.push(localRing);
                }
              } else {
                const clippedRing = clipRingToSquare(localRing, localMin, localMax);
                if (clippedRing) outRings.push(clippedRing);
              }
            }
            if (outRings.length > 0) clipped.push({ ...indexed.polygon, rings: outRings });
          }
          const encoded = encodePaintTile(clipped, [0, 0], unitMetres);
          const bytes = encoded.buffer.slice(
            encoded.byteOffset,
            encoded.byteOffset + encoded.byteLength,
          ) as ArrayBuffer;
          return { response: { id, kind: "paint", bytes }, transfer: [bytes] };
        }
        if (request.kind === "lane-highlight") {
          // The z16 street tiles the approach passes through; the way is joined
          // across them. Sampled along each segment, not only at its vertices,
          // so a sparse approach still loads a tile it crosses in between.
          const keys = new Map<string, { x: number; y: number }>();
          for (const [lng, lat] of approachSamples(request.approach)) {
            const cell = z16Cell(lng, lat);
            keys.set(`${cell.x}/${cell.y}`, cell);
          }
          const tiles = (
            await Promise.all(
              [...keys.values()].map(async ({ x, y }) => {
                const tile = await decodedTile(
                  expand(request.streetTemplate, 16, x, y),
                  STREET_LAYERS,
                  signal,
                  true,
                );
                return tile ? [{ z: 16 as const, x, y, tile }] : [];
              }),
            )
          ).flat();
          signal.throwIfAborted();
          const answer = laneHighlight({
            tiles,
            wayId: request.wayId,
            approach: request.approach,
            engineLanes: request.engineLanes,
            recommended: request.recommended,
            classes: request.classes,
          });
          return { response: { id, kind: "lane-highlight", answer }, transfer: [] };
        }
        const { instances, partial } = await objectsOf(request, signal);
        signal.throwIfAborted();
        // Send copies: the cached arrays must never be transferred (and detached).
        const copies = instances.map((set) => ({
          ...set,
          data: set.data.slice(),
          ...(set.signalNodes ? { signalNodes: set.signalNodes.slice() } : {}),
        }));
        return {
          response: { id, kind: "objects", instances: copies, ...(partial ? { partial } : {}) },
          transfer: copies.flatMap((set) =>
            set.signalNodes ? [set.data.buffer, set.signalNodes.buffer] : [set.data.buffer],
          ),
        };
      } catch (error) {
        return {
          response: { id, error: signal.aborted ? "cancelled" : String(error) },
          transfer: [],
        };
      } finally {
        active.delete(id);
        // A failed lane download can leave other tiles from that approach pending.
        controller.abort();
      }
    },
  };
}
