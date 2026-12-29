import type { TileFeature } from "./decode";
import { bufferPolyline, dashes, offsetPolyline, type Pt, type Ring, slice } from "./geometry";
import {
  type CrossSection,
  isMajorClass,
  isMotorRoad,
  layerOf,
  type PaintKind,
  type PaintPolygon,
} from "./roads";

/**
 * Lane strips, dividers and their trimming at junctions (spec §5.3, §5.4).
 * Metres in the tile frame, as in `roads.ts`.
 */

/** A paintable stretch of a road line between junctions, along travel. */
export interface RoadPiece {
  /** The whole line in metres, oriented along travel. */
  line: Pt[];
  startM: number;
  endM: number;
  /** The piece starts or ends at a junction's cut-back point (a stop line at the end). */
  startAtJunction: boolean;
  endAtJunction: boolean;
  /** Distances of the vertices the piece runs between (the junction centre or the line's end). */
  startVertexM: number;
  endVertexM: number;
}

const LINE_HALF_WIDTH = 0.075;
const DASH: [number, number] = [3, 6];
const MAJOR_DASH: [number, number] = [6, 12];
const JUNCTION_CLEARANCE_M = 1;
const MIN_PIECE_M = 0.1;

type VertexKey = number | string;
interface MeetingEntry {
  road: number;
  layer: number;
  half: number;
}
interface Stop {
  d: number;
  cut: number;
}

const VERTEX_COORD_LIMIT = 10_000_000;
const VERTEX_COORD_STRIDE = VERTEX_COORD_LIMIT * 2 + 1;

function vertexKey(point: Pt): VertexKey {
  const rx = Math.round(point[0]);
  const ry = Math.round(point[1]);
  if (
    rx >= -VERTEX_COORD_LIMIT &&
    rx <= VERTEX_COORD_LIMIT &&
    ry >= -VERTEX_COORD_LIMIT &&
    ry <= VERTEX_COORD_LIMIT
  ) {
    return (rx + VERTEX_COORD_LIMIT) * VERTEX_COORD_STRIDE + (ry + VERTEX_COORD_LIMIT);
  }
  return `${rx},${ry}`;
}

function appendAll(dst: Ring[], src: readonly Ring[]): void {
  for (let i = 0; i < src.length; i++) dst.push(src[i] as Ring);
}

/**
 * Split each motor road line at the vertices it shares with other motor roads
 * of the same layer, and cut each side back by the largest half-width among
 * the other roads there plus 1 m. Returns, per road index, its pieces.
 */
export function junctionCuts(
  roads: TileFeature[],
  sections: CrossSection[],
  mpu: number,
): RoadPiece[][] {
  const meeting = new Map<VertexKey, MeetingEntry[]>();
  const seen = new Set<VertexKey>();
  for (let index = 0; index < roads.length; index++) {
    const road = roads[index] as TileFeature;
    const section = sections[index];
    if (road.type !== 2 || !isMotorRoad(road.props) || !section) continue;
    const entry: MeetingEntry = {
      road: index,
      layer: layerOf(road.props),
      half: section.width / 2,
    };
    seen.clear();
    for (let l = 0; l < road.geometry.length; l++) {
      const line = road.geometry[l] as Pt[];
      for (let k = 0; k < line.length; k++) {
        const key = vertexKey(line[k] as Pt);
        if (seen.has(key)) continue;
        seen.add(key);
        const list = meeting.get(key);
        if (list) list.push(entry);
        else meeting.set(key, [entry]);
      }
    }
  }

  const result = new Array<RoadPiece[]>(roads.length);
  for (let index = 0; index < roads.length; index++) {
    const road = roads[index] as TileFeature;
    const section = sections[index];
    if (road.type !== 2 || !isMotorRoad(road.props) || !section) {
      result[index] = [];
      continue;
    }
    const layer = layerOf(road.props);
    const reversed = section.reversed;
    const pieces: RoadPiece[] = [];
    for (let l = 0; l < road.geometry.length; l++) {
      const raw = road.geometry[l] as Pt[];
      const n = raw.length;
      const line = new Array<Pt>(n);
      const stops: Stop[] = [];
      let walked = 0;
      let prevX = 0;
      let prevY = 0;
      for (let k = 0; k < n; k++) {
        const point = (reversed ? raw[n - 1 - k] : raw[k]) as Pt;
        const mx = point[0] * mpu;
        const my = point[1] * mpu;
        line[k] = [mx, my];
        if (k > 0) {
          walked += Math.hypot(mx - prevX, my - prevY);
        }
        prevX = mx;
        prevY = my;
        const entries = meeting.get(vertexKey(point));
        if (entries !== undefined) {
          let hasOther = false;
          let maxHalf = Number.NEGATIVE_INFINITY;
          for (let e = 0; e < entries.length; e++) {
            const entry = entries[e] as MeetingEntry;
            if (entry.road !== index && entry.layer === layer) {
              if (!hasOther || entry.half > maxHalf) {
                maxHalf = entry.half;
                hasOther = true;
              }
            }
          }
          if (hasOther) {
            stops.push({ d: walked, cut: maxHalf + JUNCTION_CLEARANCE_M });
          }
        }
      }

      let fromD = 0;
      let fromCut = 0;
      let stopStart = 0;
      if (stops.length > 0 && (stops[0] as Stop).d === 0) {
        fromCut = (stops[0] as Stop).cut;
        stopStart = 1;
      }
      for (let s = stopStart; s < stops.length; s++) {
        const stop = stops[s] as Stop;
        const startM = fromD + fromCut;
        const endM = stop.d - stop.cut;
        if (endM - startM >= MIN_PIECE_M) {
          pieces.push({
            line,
            startM,
            endM,
            startAtJunction: fromCut > 0,
            endAtJunction: stop.cut > 0,
            startVertexM: fromD,
            endVertexM: stop.d,
          });
        }
        fromD = stop.d;
        fromCut = stop.cut;
      }
      if (stops.length === 0 || (stops[stops.length - 1] as Stop).d !== walked) {
        const startM = fromD + fromCut;
        const endM = walked;
        if (endM - startM >= MIN_PIECE_M) {
          pieces.push({
            line,
            startM,
            endM,
            startAtJunction: fromCut > 0,
            endAtJunction: false,
            startVertexM: fromD,
            endVertexM: walked,
          });
        }
      }
    }
    result[index] = pieces;
  }
  return result;
}

function appendStroke(dst: Ring[], line: Pt[], dash: [number, number] | null): void {
  if (line.length < 2) return;
  if (!dash) {
    appendAll(dst, bufferPolyline(line, LINE_HALF_WIDTH));
    return;
  }
  const pieces = dashes(line, dash[0], dash[1]);
  for (let i = 0; i < pieces.length; i++) {
    appendAll(dst, bufferPolyline(pieces[i] as Pt[], LINE_HALF_WIDTH));
  }
}

/** Bus and cycle strips, lane dividers on marked roads and every cycle lane's edge line. */
export function lanePaint(
  roads: TileFeature[],
  sections: CrossSection[],
  cuts: RoadPiece[][],
  _mpu: number,
): PaintPolygon[] {
  const out: PaintPolygon[] = [];
  for (let index = 0; index < roads.length; index++) {
    const road = roads[index] as TileFeature;
    const section = sections[index];
    if (road.type !== 2 || !isMotorRoad(road.props) || !section) continue;
    const roadCuts = cuts[index];
    if (!roadCuts || roadCuts.length === 0) continue;

    const busRings: Ring[] = [];
    const cycleRings: Ring[] = [];
    const markingRings: Ring[] = [];
    const sameDirection = isMajorClass(String(road.props.class)) ? MAJOR_DASH : DASH;
    let motorLanes = 0;
    for (let j = 0; j < section.lanes.length; j++) {
      if (section.lanes[j]?.kind !== "cycle") motorLanes++;
    }

    for (let c = 0; c < roadCuts.length; c++) {
      const piece = roadCuts[c] as RoadPiece;
      const segment = slice(piece.line, piece.startM, piece.endM);
      if (segment.length < 2) continue;
      for (let j = 0; j < section.lanes.length; j++) {
        const lane = section.lanes[j];
        if (!lane || lane.kind === "general") continue;
        const target = lane.kind === "bus" ? busRings : cycleRings;
        appendAll(target, bufferPolyline(offsetPolyline(segment, lane.offset), lane.width / 2));
      }
      for (let j = 0; j + 1 < section.lanes.length; j++) {
        const a = section.lanes[j];
        const b = section.lanes[j + 1];
        if (!a || !b) continue;
        if (a.kind === "cycle" || b.kind === "cycle") {
          const cycle = a.kind === "cycle" ? a : b;
          const boundary = offsetPolyline(segment, a.offset + a.width / 2);
          appendStroke(markingRings, boundary, cycle.exclusive ? null : DASH);
        } else if (section.marked) {
          const boundary = offsetPolyline(segment, a.offset + a.width / 2);
          const dash = a.dir === b.dir ? sameDirection : motorLanes >= 4 ? null : DASH;
          appendStroke(markingRings, boundary, dash);
        }
      }
    }

    const layer = layerOf(road.props);
    if (busRings.length > 0) out.push({ kind: "bus" as PaintKind, layer, rings: busRings });
    if (cycleRings.length > 0) out.push({ kind: "cycle" as PaintKind, layer, rings: cycleRings });
    if (markingRings.length > 0) {
      out.push({ kind: "marking" as PaintKind, layer, rings: markingRings });
    }
  }
  return out;
}
