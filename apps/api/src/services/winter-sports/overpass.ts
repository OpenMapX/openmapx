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

function assembleRings(ways: LngLat[][]): LngLat[][] {
  // Index both ends without rounding. A way can be traversed in either direction.
  const byEndpoint = new Map<string, Set<LngLat[]>>();
  for (const way of ways) {
    if (way.length < 2) continue;
    for (const key of [String(way[0]), String(way.at(-1))]) {
      const adjacent = byEndpoint.get(key) ?? new Set<LngLat[]>();
      adjacent.add(way);
      byEndpoint.set(key, adjacent);
    }
  }

  const rings: LngLat[][] = [];
  for (const [start, adjacent] of byEndpoint) {
    if (!adjacent.size) continue;
    const path: LngLat[][] = [];
    const positions = new Map<string, number>();
    let tail = start;
    while (true) {
      const way = byEndpoint.get(tail)?.values().next().value;
      if (!way) {
        // Backtrack past a dangling way and try any other ways at its start.
        const previous = path.pop();
        if (!previous) break;
        tail = String(previous[0]);
        positions.delete(tail);
        continue;
      }

      byEndpoint.get(tail)?.delete(way);
      if (String(way[0]) !== tail) way.reverse();
      positions.set(tail, path.length);
      path.push(way);
      tail = String(way.at(-1));
      byEndpoint.get(tail)?.delete(way);

      // A repeated endpoint closes only the loop, even if the path started outside it.
      const from = positions.get(tail);
      if (from === undefined) continue;
      const loop = path.splice(from);
      for (const segment of loop) positions.delete(String(segment[0]));
      const ring = loop.flatMap((segment, i) => (i === 0 ? segment : segment.slice(1)));
      if (ring.length >= 4) rings.push(ring);
    }
  }
  return rings;
}

function onBoundary([x, y]: LngLat, ring: LngLat[]): boolean {
  return ring.some(([ax, ay], index) => {
    const next = ring[index + 1];
    if (!next) return false;
    const [bx, by] = next;
    return (
      x >= Math.min(ax, bx) &&
      x <= Math.max(ax, bx) &&
      y >= Math.min(ay, by) &&
      y <= Math.max(ay, by) &&
      (x - ax) * (by - ay) === (y - ay) * (bx - ax)
    );
  });
}

function twiceArea(ring: LngLat[]): number {
  let sum = 0;
  for (const [index, [x, y]] of ring.entries()) {
    const next = ring[index + 1];
    if (next) sum += x * next[1] - y * next[0];
  }
  return Math.abs(sum);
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
      .filter((way) => way.length >= 4 && String(way[0]) === String(way.at(-1)))
      .map((way) => [way]);
  }

  const polygons = assembleRings(outer).map((ring) => [ring]);
  // Probe each candidate separately. A hole can touch one shell at a vertex,
  // and an island's shell can lie inside a larger outer.
  const candidates = polygons
    .map((polygon) => ({ polygon, area: twiceArea(polygon[0] ?? []) }))
    .sort((a, b) => a.area - b.area);
  for (const hole of assembleRings(inner)) {
    for (const { polygon } of candidates) {
      const ring = polygon[0];
      if (!ring) continue;
      const point = hole.find((vertex) => !onBoundary(vertex, ring));
      if (point && pointInIsochroneGeometry(point, { type: "Polygon", coordinates: [ring] })) {
        polygon.push(hole);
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
