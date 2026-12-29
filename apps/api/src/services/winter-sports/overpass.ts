import type {
  LineStringGeometry,
  LngLat,
  MultiLineStringGeometry,
  MultiPolygonGeometry,
  OverpassElement,
  OverpassRelation,
  PolygonGeometry,
} from "@openmapx/core";
import { overpassQuery, pointInIsochroneGeometry } from "@openmapx/core";
import { withContributors } from "@openmapx/mobility-core/contributors";
import { buildWinterSportsAreaQuery, buildWinterSportsQuery } from "./query";
import type {
  WinterSportsArea,
  WinterSportsFeaturesResponse,
  WinterSportsLift,
  WinterSportsPiste,
} from "./types";

function coordinates(
  geometry: Array<{ lat: number; lon: number } | null> | undefined,
): [number, number][] {
  const result: [number, number][] = [];
  for (const point of geometry ?? []) {
    // Bbox-clipped geometry can contain nulls. Never bridge the missing segment.
    if (!point) return [];
    result.push([point.lon, point.lat]);
  }
  return result;
}

function parseBool(tags: Record<string, string>, key: string): boolean {
  return tags[key] === "yes";
}

function parseNullableBool(tags: Record<string, string>, key: string): boolean | null {
  if (tags[key] === "yes") return true;
  if (tags[key] === "no") return false;
  return null;
}

function parseNullableInt(tags: Record<string, string>, key: string): number | null {
  const val = tags[key];
  if (!val) return null;
  const n = Number.parseInt(val, 10);
  return Number.isFinite(n) ? n : null;
}

function extractPistes(elements: OverpassElement[]): WinterSportsPiste[] {
  const pistes: WinterSportsPiste[] = [];

  for (const el of elements) {
    const tags = el.tags ?? {};
    if (!tags["piste:type"]) continue;

    let geometry: LineStringGeometry | MultiLineStringGeometry | null = null;

    if (el.type === "way") {
      const line = coordinates(el.geometry);
      if (line.length >= 2) geometry = { type: "LineString", coordinates: line };
    } else if (el.type === "relation") {
      const lines = (el.members ?? [])
        .filter((member) => member.type === "way")
        .map((member) => coordinates(member.geometry))
        .filter((line) => line.length >= 2);
      if (lines.length > 0) geometry = { type: "MultiLineString", coordinates: lines };
    }

    if (!geometry) continue;

    pistes.push({
      id: `osm:${el.type}/${el.id}`,
      name: tags["piste:name"] || tags.name || "",
      type: tags["piste:type"],
      difficulty: tags["piste:difficulty"] || "",
      grooming: tags["piste:grooming"] || "",
      lit: parseBool(tags, "piste:lit"),
      snowmaking: parseBool(tags, "piste:snowmaking"),
      ref: tags["piste:ref"] || tags.ref || "",
      geometry,
    });
  }

  return pistes;
}

function extractLifts(elements: OverpassElement[]): WinterSportsLift[] {
  const lifts: WinterSportsLift[] = [];

  for (const el of elements) {
    if (el.type !== "way") continue;
    const tags = el.tags ?? {};
    if (!tags.aerialway) continue;

    const line = coordinates(el.geometry);
    if (line.length < 2) continue;
    const geometry: LineStringGeometry = { type: "LineString", coordinates: line };

    lifts.push({
      id: `osm:way/${el.id}`,
      name: tags.name || "",
      aerialway: tags.aerialway,
      occupancy: parseNullableInt(tags, "aerialway:occupancy"),
      capacity: parseNullableInt(tags, "aerialway:capacity"),
      duration: parseNullableInt(tags, "aerialway:duration"),
      detachable: parseNullableBool(tags, "aerialway:detachable"),
      bubble: parseNullableBool(tags, "aerialway:bubble"),
      heating: parseNullableBool(tags, "aerialway:heating"),
      geometry,
    });
  }

  return lifts;
}

interface WaySegment {
  points: LngLat[];
  start: string;
  end: string;
}

const SLAB_INDEX_MIN_VERTICES = 65;
const SLAB_MAX_BUCKETS = 128;
const SLAB_SPAN_THRESHOLD = 16;

interface RingSlabIndex {
  minY: number;
  slabHeight: number;
  numSlabs: number;
  slabs: number[][];
  spanningEdges: number[];
}

interface OuterCandidate {
  polygon: LngLat[][];
  ring: LngLat[];
  area: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  finite: boolean;
  slabIndex: RingSlabIndex | null | undefined;
}

function pointKey(point: LngLat): string {
  return `${point[0]},${point[1]}`;
}

function assembleRings(ways: LngLat[][]): LngLat[][] {
  // Index both ends without rounding. A way can be traversed in either direction.
  const byEndpoint = new Map<string, Set<WaySegment>>();
  for (let i = 0; i < ways.length; i++) {
    const way = ways[i];
    if (!way || way.length < 2) continue;
    const first = way[0];
    const last = way[way.length - 1];
    if (!first || !last) continue;
    const start = pointKey(first);
    const end = pointKey(last);
    const segment: WaySegment = { points: way, start, end };

    let startAdj = byEndpoint.get(start);
    if (!startAdj) {
      startAdj = new Set<WaySegment>();
      byEndpoint.set(start, startAdj);
    }
    startAdj.add(segment);

    if (end !== start) {
      let endAdj = byEndpoint.get(end);
      if (!endAdj) {
        endAdj = new Set<WaySegment>();
        byEndpoint.set(end, endAdj);
      }
      endAdj.add(segment);
    }
  }

  const rings: LngLat[][] = [];
  for (const [start, adjacent] of byEndpoint) {
    if (!adjacent.size) continue;
    const path: WaySegment[] = [];
    const positions = new Map<string, number>();
    let tail = start;
    while (true) {
      const tailAdj = byEndpoint.get(tail);
      const segment = tailAdj?.values().next().value;
      if (!segment) {
        // Backtrack past a dangling way and try any other ways at its start.
        const previous = path.pop();
        if (!previous) break;
        tail = previous.start;
        positions.delete(tail);
        continue;
      }

      tailAdj.delete(segment);
      if (segment.start !== tail) {
        segment.points.reverse();
        const prevStart = segment.start;
        segment.start = segment.end;
        segment.end = prevStart;
      }
      positions.set(tail, path.length);
      path.push(segment);
      tail = segment.end;
      byEndpoint.get(tail)?.delete(segment);

      // A repeated endpoint closes only the loop, even if the path started outside it.
      const from = positions.get(tail);
      if (from === undefined) continue;
      const loop = path.splice(from);
      for (let i = 0; i < loop.length; i++) {
        const seg = loop[i];
        if (seg) positions.delete(seg.start);
      }
      let ring: LngLat[];
      if (loop.length === 1) {
        ring = loop[0]?.points ?? [];
      } else {
        ring = [];
        for (let i = 0; i < loop.length; i++) {
          const pts = loop[i]?.points;
          if (!pts) continue;
          for (let j = i === 0 ? 0 : 1; j < pts.length; j++) {
            const pt = pts[j];
            if (pt) ring.push(pt);
          }
        }
      }
      if (ring.length >= 4) rings.push(ring);
    }
  }
  return rings;
}

function ringBboxAndTwiceArea(ring: LngLat[]): {
  area: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  finite: boolean;
} {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let finite = true;
  let sum = 0;
  const len = ring.length;
  for (let i = 0; i < len; i++) {
    const pt = ring[i];
    if (!pt) continue;
    const x = pt[0];
    const y = pt[1];
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      finite = false;
    } else {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const next = ring[i + 1];
    if (next) sum += x * next[1] - y * next[0];
  }
  return { area: Math.abs(sum), minX, minY, maxX, maxY, finite };
}

function ringBbox(ring: LngLat[]): {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  finite: boolean;
} {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let finite = true;
  for (let i = 0; i < ring.length; i++) {
    const pt = ring[i];
    if (!pt) continue;
    const x = pt[0];
    const y = pt[1];
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      finite = false;
    } else {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  return { minX, minY, maxX, maxY, finite };
}

function getSlabIndex(candidate: OuterCandidate): RingSlabIndex | null {
  if (candidate.slabIndex !== undefined) return candidate.slabIndex;
  const { ring, minY, maxY, finite } = candidate;
  const edgeCount = ring.length - 1;
  const first = ring[0];
  const last = ring[edgeCount];
  if (
    !finite ||
    ring.length < SLAB_INDEX_MIN_VERTICES ||
    !(maxY > minY) ||
    !first ||
    !last ||
    first[0] !== last[0] ||
    first[1] !== last[1]
  ) {
    candidate.slabIndex = null;
    return null;
  }

  const numSlabs = Math.min(SLAB_MAX_BUCKETS, Math.max(16, edgeCount >> 2));
  const slabHeight = (maxY - minY) / numSlabs;
  const slabs: number[][] = Array.from({ length: numSlabs }, () => []);
  const spanningEdges: number[] = [];

  for (let i = 0; i < edgeCount; i++) {
    const a = ring[i];
    const b = ring[i + 1];
    if (!a || !b) continue;
    const ay = a[1];
    const by = b[1];
    const eyMin = Math.min(ay, by);
    const eyMax = Math.max(ay, by);
    let s0 = Math.floor((eyMin - minY) / slabHeight);
    let s1 = Math.floor((eyMax - minY) / slabHeight);
    if (s0 < 0) s0 = 0;
    else if (s0 >= numSlabs) s0 = numSlabs - 1;
    if (s1 < 0) s1 = 0;
    else if (s1 >= numSlabs) s1 = numSlabs - 1;

    if (s1 - s0 > SLAB_SPAN_THRESHOLD) {
      spanningEdges.push(i);
    } else {
      for (let s = s0; s <= s1; s++) {
        slabs[s]?.push(i);
      }
    }
  }

  const index: RingSlabIndex = { minY, slabHeight, numSlabs, slabs, spanningEdges };
  candidate.slabIndex = index;
  return index;
}

function slabForY(index: RingSlabIndex, y: number): number {
  const raw = Math.floor((y - index.minY) / index.slabHeight);
  if (raw <= 0) return 0;
  if (raw >= index.numSlabs) return index.numSlabs - 1;
  return raw;
}

function onEdge(x: number, y: number, a: LngLat, b: LngLat): boolean {
  const ax = a[0];
  const ay = a[1];
  const bx = b[0];
  const by = b[1];
  return (
    x >= Math.min(ax, bx) &&
    x <= Math.max(ax, bx) &&
    y >= Math.min(ay, by) &&
    y <= Math.max(ay, by) &&
    (x - ax) * (by - ay) === (y - ay) * (bx - ax)
  );
}

function onBoundary(x: number, y: number, candidate: OuterCandidate): boolean {
  const { ring } = candidate;
  const slabIndex = getSlabIndex(candidate);
  if (slabIndex) {
    const bucket = slabIndex.slabs[slabForY(slabIndex, y)];
    if (bucket) {
      for (let k = 0; k < bucket.length; k++) {
        const edgeIdx = bucket[k];
        if (edgeIdx === undefined) continue;
        const a = ring[edgeIdx];
        const b = ring[edgeIdx + 1];
        if (a && b && onEdge(x, y, a, b)) return true;
      }
    }
    const spanning = slabIndex.spanningEdges;
    for (let k = 0; k < spanning.length; k++) {
      const edgeIdx = spanning[k];
      if (edgeIdx === undefined) continue;
      const a = ring[edgeIdx];
      const b = ring[edgeIdx + 1];
      if (a && b && onEdge(x, y, a, b)) return true;
    }
    return false;
  }

  const limit = ring.length - 1;
  for (let i = 0; i < limit; i++) {
    const a = ring[i];
    const b = ring[i + 1];
    if (a && b && onEdge(x, y, a, b)) return true;
  }
  return false;
}

function pointInCandidateRing(point: LngLat, candidate: OuterCandidate): boolean {
  const slabIndex = getSlabIndex(candidate);
  if (!slabIndex) {
    return pointInIsochroneGeometry(point, { type: "Polygon", coordinates: [candidate.ring] });
  }

  const [x, y] = point;
  const { ring } = candidate;
  let inside = false;
  const testEdges = (edges: number[] | undefined): boolean => {
    if (!edges) return false;
    for (let k = 0; k < edges.length; k++) {
      const edgeIdx = edges[k];
      if (edgeIdx === undefined) continue;
      const previous = ring[edgeIdx];
      const current = ring[edgeIdx + 1];
      if (!previous || !current) continue;
      const xi = current[0];
      const yi = current[1];
      const xj = previous[0];
      const yj = previous[1];
      if (
        x >= Math.min(xi, xj) &&
        x <= Math.max(xi, xj) &&
        y >= Math.min(yi, yj) &&
        y <= Math.max(yi, yj) &&
        (x - xi) * (yj - yi) === (y - yi) * (xj - xi)
      ) {
        return true;
      }
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
        inside = !inside;
      }
    }
    return false;
  };

  if (testEdges(slabIndex.slabs[slabForY(slabIndex, y)])) return true;
  if (testEdges(slabIndex.spanningEdges)) return true;
  return inside;
}

function relationPolygons(relation: OverpassRelation): MultiPolygonGeometry["coordinates"] {
  const multipolygon = relation.tags?.type === "multipolygon";
  const outer: LngLat[][] = [];
  const inner: LngLat[][] = [];
  for (const member of relation.members ?? []) {
    if (member.type !== "way") continue;
    // Even closed, an unlabelled site member may be a run or a lift.
    if (member.role === "outer" || (multipolygon && member.role === ""))
      outer.push(coordinates(member.geometry));
    if (member.role === "inner") inner.push(coordinates(member.geometry));
  }

  if (!multipolygon) {
    return outer
      .filter((way) => {
        const first = way[0];
        const last = way[way.length - 1];
        return (
          way.length >= 4 &&
          first !== undefined &&
          last !== undefined &&
          pointKey(first) === pointKey(last)
        );
      })
      .map((way) => [way]);
  }

  const polygons = assembleRings(outer).map((ring) => [ring]);
  // Probe each candidate separately. A hole can touch one shell at a vertex,
  // and an island's shell can lie inside a larger outer.
  const candidates: OuterCandidate[] = polygons
    .map((polygon) => {
      const ring = polygon[0] ?? [];
      const stats = ringBboxAndTwiceArea(ring);
      return { polygon, ring, ...stats, slabIndex: undefined };
    })
    .sort((a, b) => a.area - b.area);

  for (const hole of assembleRings(inner)) {
    const hBox = ringBbox(hole);
    for (let ci = 0; ci < candidates.length; ci++) {
      const candidate = candidates[ci];
      if (!candidate || candidate.ring.length === 0) continue;
      if (
        hBox.finite &&
        candidate.finite &&
        (hBox.maxX < candidate.minX ||
          hBox.minX > candidate.maxX ||
          hBox.maxY < candidate.minY ||
          hBox.minY > candidate.maxY)
      ) {
        continue;
      }

      let point: LngLat | undefined;
      let outsideBbox = false;
      for (let vi = 0; vi < hole.length; vi++) {
        const vertex = hole[vi];
        if (!vertex) continue;
        const vx = vertex[0];
        const vy = vertex[1];
        if (
          candidate.finite &&
          Number.isFinite(vx) &&
          Number.isFinite(vy) &&
          (vx < candidate.minX || vx > candidate.maxX || vy < candidate.minY || vy > candidate.maxY)
        ) {
          outsideBbox = true;
          break;
        }
        if (!onBoundary(vx, vy, candidate)) {
          point = vertex;
          break;
        }
      }

      if (!outsideBbox && point && pointInCandidateRing(point, candidate)) {
        candidate.polygon.push(hole);
        break;
      }
    }
  }
  return polygons;
}

function extractAreas(elements: OverpassElement[]): WinterSportsArea[] {
  const areas: WinterSportsArea[] = [];

  for (const el of elements) {
    const tags = el.tags ?? {};
    if (tags.landuse !== "winter_sports" && tags.site !== "piste") continue;

    let geometry: PolygonGeometry | MultiPolygonGeometry | null = null;

    if (el.type === "way") {
      const ring = coordinates(el.geometry);
      if (ring.length >= 4) geometry = { type: "Polygon", coordinates: [ring] };
    } else if (el.type === "relation") {
      const polygons = relationPolygons(el);
      if (polygons.length > 0) geometry = { type: "MultiPolygon", coordinates: polygons };
    }

    if (!geometry) continue;

    areas.push({
      id: `osm:${el.type}/${el.id}`,
      name: tags.name || "",
      geometry,
    });
  }

  return areas;
}

export async function fetchWinterSportsFeatures(
  south: number,
  west: number,
  north: number,
  east: number,
  /** Told when the resort areas are missing because their lookup failed. */
  onIncomplete: () => void = () => {},
): Promise<WinterSportsFeaturesResponse> {
  const query = buildWinterSportsQuery(south, west, north, east);
  const areasQuery = buildWinterSportsAreaQuery(south, west, north, east);

  const area = [west, south, east, north] as const;
  const [mainResult, areasResult] = await Promise.allSettled([
    overpassQuery(query, { area }),
    overpassQuery(areasQuery, { area }),
  ]);

  if (mainResult.status === "rejected") throw mainResult.reason;
  if (areasResult.status === "rejected") onIncomplete();

  const mainCredits = mainResult.value.contributors ?? [];
  const pistes = extractPistes(mainResult.value.elements).map((record) =>
    withContributors(record, mainCredits),
  );
  const lifts = extractLifts(mainResult.value.elements).map((record) =>
    withContributors(record, mainCredits),
  );
  const areas =
    areasResult.status === "fulfilled"
      ? extractAreas(areasResult.value.elements).map((record) =>
          withContributors(record, areasResult.value.contributors ?? []),
        )
      : [];

  return { pistes, lifts, areas };
}
