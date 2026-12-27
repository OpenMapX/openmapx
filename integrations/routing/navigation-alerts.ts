import { haversineDistance, itemAt, type LngLat, numberAt } from "@openmapx/core";

/**
 * `GET /navigation/alerts` — approach hazards from OpenStreetMap (stop signs,
 * level crossings, speed bumps, speed cameras) inside a bounding box.
 *
 * A hazard only concerns a driver who travels along the road that carries it,
 * and often only in one direction: a stop sign mapped on a side street a few
 * metres before a junction must not warn the driver on the priority road, and
 * `direction=forward` limits it to traffic following the way's digitisation.
 * So each hazard carries its roads — the OSM ways it sits on, as a short slice
 * of geometry around it — and, per road, whether it applies to traffic
 * travelling that way forward and/or backward as it reaches the hazard. The
 * client then accepts a hazard only when the route arrives at it along one of
 * those roads in an applicable direction (`projectRoadAlertsOntoRoute` in
 * `@openmapx/core`); OSM tagging semantics stay here, in one place.
 */

export type RoadAlertType =
  | "speed_camera"
  | "railway_crossing"
  | "stop"
  | "give_way"
  | "pedestrian_crossing"
  | "traffic_calming";

/** Stop and give-way signs share every direction rule: both guard an approach to a junction. */
function isSign(type: RoadAlertType): boolean {
  return type === "stop" || type === "give_way";
}

/** A road carrying a hazard, and the travel directions along it the hazard applies to. */
export interface RoadAlertRoad {
  /** OSM way id. */
  wayId: number;
  /**
   * The way's geometry up to {@link ROAD_CONTEXT_REACH_M} either side of the
   * hazard, in the way's digitisation order.
   */
  line: LngLat[];
  /** Index of the hazard's position on this road within `line`. */
  anchorIndex: number;
  /** Applies to traffic travelling in the way's digitisation direction. */
  forward: boolean;
  /** Applies to traffic travelling against the way's digitisation direction. */
  backward: boolean;
}

/** An approach hazard before it is projected onto a route. */
export interface RawRoadAlert {
  id: string;
  type: RoadAlertType;
  /** The mapped OSM node position. */
  lat: number;
  lng: number;
  speedLimitKmh?: number;
  /** Never empty: a hazard on no applicable road is not returned. */
  roads: RoadAlertRoad[];
}

export interface AlertBounds {
  south: number;
  west: number;
  north: number;
  east: number;
}

/**
 * How far each road slice reaches either side of its hazard, metres. The client
 * looks up to 30 m back along the road for evidence that the route arrives
 * along it, so this must stay above that.
 */
export const ROAD_CONTEXT_REACH_M = 35;
/** An undirected stop applies toward a junction no further than this along its road. */
const JUNCTION_SEARCH_M = 40;
/** A hazard mapped beside the road attaches to roads within this distance. */
const OFF_ROAD_SNAP_M = 15;
/** …and only to those no more than this further away than the nearest one. */
const OFF_ROAD_TIE_M = 3;

/**
 * `traffic_calming` values that change the road's height — what the "speed
 * bump" alert announces. Lateral devices (chicane, choker, island) and painted
 * markings are not announced.
 */
const VERTICAL_CALMING = new Set([
  "bump",
  "mini_bumps",
  "hump",
  "table",
  "cushion",
  "rumble_strip",
  "dip",
  "double_dip",
  "dynamic_bump",
  "choked_table",
  "choked_cushion",
  "choked_hump",
]);

/** Railway values whose track no longer (or not yet) carries trains. */
const INACTIVE_RAILWAY = new Set([
  "abandoned",
  "disused",
  "razed",
  "dismantled",
  "proposed",
  "construction",
]);

/**
 * Relative importance of drivable road classes. At a junction the lower-ranked
 * approaches are the ones a stop sign mapped on the junction node itself can
 * apply to. Ways absent from this table do not count as roads at a junction.
 */
const ROAD_RANK: Record<string, number> = {
  motorway: 13,
  trunk: 12,
  primary: 11,
  secondary: 10,
  tertiary: 9,
  motorway_link: 8,
  trunk_link: 8,
  primary_link: 7,
  secondary_link: 7,
  tertiary_link: 6,
  unclassified: 5,
  residential: 4,
  living_street: 3,
  road: 3,
  busway: 3,
  service: 2,
  track: 1,
};

type Direction = "forward" | "backward" | "both";
interface Flags {
  forward: boolean;
  backward: boolean;
}

/** An element of the Overpass answer, as far as this module reads it. */
export interface AlertOverpassElement {
  type: string;
  id: number;
  lat?: number;
  lon?: number;
  tags?: Record<string, string>;
  nodes?: number[];
  geometry?: ({ lat: number; lon: number } | null)[];
}

interface Way {
  id: number;
  tags: Record<string, string>;
  nodes: number[];
  /** Aligned with `nodes`; absent for ways fetched only for their topology. */
  coords?: LngLat[];
  /** Cached cumulative distances along `coords`, computed lazily. */
  cum?: number[];
  /** Cached 3× unrolled geometry and cumulative distances for closed ways, computed lazily. */
  unrolled?: { coords: LngLat[]; cum: number[]; perimeter: number };
}

/**
 * One Overpass query for every hazard in the box and the context needed to
 * resolve it: the highway ways each hazard sits on (with geometry), the
 * railways at level crossings (lifecycle), the ways around undirected stop
 * signs (to find the junction they face) and roads near hazards mapped beside
 * the road.
 */
export function buildNavigationAlertsQuery({ south, west, north, east }: AlertBounds): string {
  const b = `${south},${west},${north},${east}`;
  const explicitDirection = "^(forward|backward|both)$";
  return [
    "[out:json][timeout:25];",
    `(node["highway"="speed_camera"](${b});node["railway"="level_crossing"](${b});`,
    `node["highway"="stop"](${b});node["highway"="give_way"](${b});`,
    // Only marked, unsignalised crossings: each crossing node also pulls in
    // its footways and roads, and every crossing of a dense city would risk
    // the timeout that drops all the other alerts. `alertType` stays the rule.
    `node["highway"="crossing"]["crossing"~"^(zebra|marked|uncontrolled)$"](${b});`,
    `node["highway"="crossing"]["crossing:markings"]["crossing:markings"!="no"]["crossing"!="traffic_signals"](${b});`,
    `node["traffic_calming"](${b});)->.alerts;`,
    ".alerts out body;",
    'way(bn.alerts)["highway"]->.roads;',
    ".roads out body geom;",
    'node.alerts["railway"="level_crossing"]->.crossings;',
    'way(bn.crossings)["railway"];',
    "out body;",
    `node.alerts["highway"~"^(stop|give_way)$"]["stop"!="all"]["direction"!~"${explicitDirection}"]`,
    `["stop:direction"!~"${explicitDirection}"]->.undirected;`,
    `(way(around.undirected:${JUNCTION_SEARCH_M})["highway"]; - .roads;);out body;`,
    "node.alerts(w.roads)->.onRoad;",
    "(.alerts; - .onRoad;)->.offRoad;",
    `way(around.offRoad:${OFF_ROAD_SNAP_M})["highway"];`,
    "out body geom;",
  ].join("");
}

const KMH_PER_UNIT: Record<string, number> = {
  "km/h": 1,
  kmh: 1,
  kph: 1,
  mph: 1.609344,
  knots: 1.852,
};

/** An OSM `maxspeed` tag in km/h (its default unit), or undefined when it is not one speed. */
function parseMaxspeedKmh(value: string | undefined): number | undefined {
  const match = value?.trim().match(/^(\d+(?:\.\d+)?)\s*([a-z/]*)$/i);
  if (!match) return undefined;
  const [, amount = "", unit = ""] = match;
  const factor = KMH_PER_UNIT[unit.toLowerCase() || "km/h"];
  const kmh = factor === undefined ? 0 : Math.round(Number(amount) * factor);
  return kmh > 0 ? kmh : undefined;
}

const MARKED_CROSSINGS = new Set(["zebra", "marked", "uncontrolled"]);

/**
 * A marked crossing without traffic lights: drivers must give way to people on
 * it, so it is worth a heads-up. Signalised crossings are governed by the
 * lights instead.
 */
function markedCrossing(tags: Record<string, string>): boolean {
  if (tags.crossing === "traffic_signals") return false;
  const markings = tags["crossing:markings"];
  return MARKED_CROSSINGS.has(tags.crossing ?? "") || (markings !== undefined && markings !== "no");
}

function alertType(tags: Record<string, string>): RoadAlertType | null {
  if (tags.highway === "speed_camera") return "speed_camera";
  if (tags.railway === "level_crossing") return "railway_crossing";
  if (tags.highway === "stop") return "stop";
  if (tags.highway === "give_way") return "give_way";
  if (tags.highway === "crossing" && markedCrossing(tags)) return "pedestrian_crossing";
  const calming = tags.traffic_calming;
  if (calming?.split(";").some((value) => VERTICAL_CALMING.has(value.trim()))) {
    return "traffic_calming";
  }
  return null;
}

/**
 * The travel direction a node on a way applies to, from `stop:direction`
 * (stop signs) or `direction`. Compass and numeric values describe a sign
 * standing beside the road, which this cannot place on a carriageway, so they
 * count as unknown.
 */
function explicitDirection(tags: Record<string, string>, type: RoadAlertType): Direction | null {
  // A pedestrian crossing applies to traffic in both directions.
  if (type === "pedestrian_crossing") return null;
  const candidates = isSign(type) ? [tags["stop:direction"], tags.direction] : [tags.direction];
  for (const value of candidates) {
    if (value === "forward" || value === "backward" || value === "both") return value;
  }
  return null;
}

function flagsFor(direction: Direction | null): Flags {
  return {
    forward: direction !== "backward",
    backward: direction !== "forward",
  };
}

function intersect(a: Flags, b: Flags): Flags {
  return { forward: a.forward && b.forward, backward: a.backward && b.backward };
}

/** Directions from which a way reaches the node at `index`; a closed way reaches every node both ways. */
function approachFlags(way: Way, index: number): Flags {
  if (isClosed(way)) return { forward: true, backward: true };
  return { forward: index > 0, backward: index < way.nodes.length - 1 };
}

function isClosed(way: Way): boolean {
  return way.nodes.length > 3 && way.nodes[0] === way.nodes[way.nodes.length - 1];
}

/** The way's {@link ROAD_RANK}; undefined for a way that is no road at a junction. */
function roadRank(way: Way): number | undefined {
  const highway = way.tags.highway;
  return highway !== undefined && Object.hasOwn(ROAD_RANK, highway)
    ? ROAD_RANK[highway]
    : undefined;
}

function isDrivable(way: Way): boolean {
  return roadRank(way) !== undefined;
}

/**
 * Ways a hazard can be met on: roads, plus cycleways for bicycle routes.
 * Footways and paths crossing a road at a speed bump or level crossing are
 * not where a vehicle meets it.
 */
function carriesTraffic(way: Way): way is Way & { coords: LngLat[] } {
  return !!way.coords && (isDrivable(way) || way.tags.highway === "cycleway");
}

/** Drivable road segments meeting at `nodeId`; three or more make a junction. */
function junctionDegree(nodeId: number, waysByNode: Map<number, Way[]>): number {
  let degree = 0;
  for (const way of waysByNode.get(nodeId) ?? []) {
    if (!isDrivable(way)) continue;
    way.nodes.forEach((id, index) => {
      if (id !== nodeId) return;
      if (index > 0) degree++;
      if (index < way.nodes.length - 1) degree++;
    });
  }
  return degree;
}

/**
 * Distance along `way` from node `index` to the first junction in the given
 * direction, within {@link JUNCTION_SEARCH_M}; null when there is none.
 */
function distanceToJunction(
  way: Way & { coords: LngLat[] },
  index: number,
  step: 1 | -1,
  waysByNode: Map<number, Way[]>,
): number | null {
  let travelled = 0;
  for (let i = index + step; i >= 0 && i < way.nodes.length; i += step) {
    travelled += haversineDistance(
      itemAt(way.coords, i - step, "way vertex"),
      itemAt(way.coords, i, "way vertex"),
    );
    if (travelled > JUNCTION_SEARCH_M) return null;
    if (junctionDegree(itemAt(way.nodes, i, "way node"), waysByNode) >= 3) return travelled;
  }
  return null;
}

/**
 * An undirected stop sign between junctions is meant for the traffic heading
 * to the nearer one (the sign stands at its stop line). With no junction close
 * by, or two equally close, it applies both ways.
 *
 * The road can continue on another way at the sign's node (a way split where a
 * speed limit changes, say), so each way leaving the node is one side to look
 * along. Traffic heading for the nearer side travels toward the node on every
 * other side and away from it on the nearer one; the flags say so per way.
 */
function inferredStopFlags(
  nodeId: number,
  parents: (Way & { coords: LngLat[] })[],
  waysByNode: Map<number, Way[]>,
): Map<Way, Flags> {
  const sides: { way: Way & { coords: LngLat[] }; step: 1 | -1; distance: number | null }[] = [];
  for (const way of parents) {
    way.nodes.forEach((id, index) => {
      if (id !== nodeId) return;
      if (index < way.nodes.length - 1) {
        sides.push({ way, step: 1, distance: distanceToJunction(way, index, 1, waysByNode) });
      }
      if (index > 0) {
        sides.push({ way, step: -1, distance: distanceToJunction(way, index, -1, waysByNode) });
      }
    });
  }
  const both = new Map(parents.map((way) => [way, { forward: true, backward: true }]));
  const found = sides.filter((side) => side.distance !== null) as {
    way: Way & { coords: LngLat[] };
    step: 1 | -1;
    distance: number;
  }[];
  found.sort((a, b) => a.distance - b.distance);
  const [nearest, second] = found;
  if (!nearest) return both;
  if (second && second.distance - nearest.distance <= 1) return both;

  const flags = new Map(parents.map((way) => [way, { forward: false, backward: false }]));
  for (const side of sides) {
    const wayFlags = flags.get(side.way);
    if (!wayFlags) continue;
    // Toward the nearer junction: along that side's step on its own way,
    // against the step (toward the node) on every other side.
    const forward = side === nearest ? side.step === 1 : side.step === -1;
    if (forward) wayFlags.forward = true;
    else wayFlags.backward = true;
  }
  return flags;
}

interface Placement {
  way: Way & { coords: LngLat[] };
  /** Node index of an on-road hazard; absent for a hazard projected from beside the road. */
  index?: number;
  flags: Flags;
  anchorAlong: number;
  anchor: LngLat;
}

/**
 * Resolve a hazard sitting on one or more highway ways into per-road flags.
 * A stop sign mapped on a junction node applies to the approaches that are
 * not the junction's main road; elsewhere a tagged direction is taken as
 * written, and an undirected stop sign faces the nearer junction.
 */
function resolveOnRoad(
  type: RoadAlertType,
  tags: Record<string, string>,
  nodeId: number,
  parents: (Way & { coords: LngLat[] })[],
  waysByNode: Map<number, Way[]>,
): Placement[] {
  const explicit = explicitDirection(tags, type);
  const placements: Placement[] = [];
  const allWay = isSign(type) && (tags.stop === "all" || explicit === "both");
  const atJunction = isSign(type) && !allWay && junctionDegree(nodeId, waysByNode) >= 3;
  const ranks = parents.flatMap((way) => roadRank(way) ?? []);
  const topRank = Math.max(...ranks);
  const ranked = ranks.some((rank) => rank < topRank);
  const inferred =
    isSign(type) && !allWay && !atJunction && explicit === null
      ? inferredStopFlags(nodeId, parents, waysByNode)
      : null;

  for (const way of parents) {
    const index = way.nodes.indexOf(nodeId);
    let flags: Flags;
    if (atJunction) {
      const rank = roadRank(way);
      if (rank === undefined) continue;
      const minorApproach = ranked ? rank < topRank : explicit !== null;
      if (!minorApproach) continue;
      flags = intersect(approachFlags(way, index), flagsFor(explicit));
    } else if (inferred) {
      flags = inferred.get(way) ?? { forward: true, backward: true };
    } else {
      flags = flagsFor(allWay ? "both" : explicit);
    }
    const cum = wayCumulative(way);
    placements.push({
      way,
      index,
      flags,
      anchorAlong: numberAt(cum, index),
      anchor: itemAt(way.coords, index, "way vertex"),
    });
  }
  return placements;
}

const OFF_ROAD_GRID_CELL_DEG = 0.001;
const OFF_ROAD_GRID_OFFSET = 200_000;
const OFF_ROAD_GRID_STRIDE = 500_000;
const OFF_ROAD_GRID_MAX_CELLS_PER_ROAD = 64;
const OFF_ROAD_GRID_MAX_LAT = 85;
const OFF_ROAD_GRID_MAX_LNG = 179.9;
const OFF_ROAD_GRID_THRESHOLD = 16;

interface OffRoadSpatialIndex {
  cells: Map<number, number[]>;
  overflow: number[];
  seen: Int32Array;
  stamp: number;
}

function offRoadGridKey(cx: number, cy: number): number {
  return (cy + OFF_ROAD_GRID_OFFSET) * OFF_ROAD_GRID_STRIDE + (cx + OFF_ROAD_GRID_OFFSET);
}

function buildOffRoadIndex(roads: readonly BoundedRoad[]): OffRoadSpatialIndex {
  const cells = new Map<number, number[]>();
  const overflow: number[] = [];
  for (let i = 0; i < roads.length; i++) {
    const road = itemAt(roads, i, "bounded road");
    if (
      !Number.isFinite(road.minLng) ||
      !Number.isFinite(road.maxLng) ||
      !Number.isFinite(road.minLat) ||
      !Number.isFinite(road.maxLat) ||
      Math.abs(road.minLat) > OFF_ROAD_GRID_MAX_LAT ||
      Math.abs(road.maxLat) > OFF_ROAD_GRID_MAX_LAT ||
      Math.abs(road.minLng) > OFF_ROAD_GRID_MAX_LNG ||
      Math.abs(road.maxLng) > OFF_ROAD_GRID_MAX_LNG
    ) {
      overflow.push(i);
      continue;
    }
    const minCx = Math.floor(road.minLng / OFF_ROAD_GRID_CELL_DEG);
    const maxCx = Math.floor(road.maxLng / OFF_ROAD_GRID_CELL_DEG);
    const minCy = Math.floor(road.minLat / OFF_ROAD_GRID_CELL_DEG);
    const maxCy = Math.floor(road.maxLat / OFF_ROAD_GRID_CELL_DEG);
    if ((maxCx - minCx + 1) * (maxCy - minCy + 1) > OFF_ROAD_GRID_MAX_CELLS_PER_ROAD) {
      overflow.push(i);
      continue;
    }
    for (let cy = minCy; cy <= maxCy; cy++) {
      for (let cx = minCx; cx <= maxCx; cx++) {
        const key = offRoadGridKey(cx, cy);
        const bucket = cells.get(key);
        if (bucket) bucket.push(i);
        else cells.set(key, [i]);
      }
    }
  }
  return { cells, overflow, seen: new Int32Array(roads.length), stamp: 0 };
}

/**
 * A hazard mapped beside the road (no highway way carries its node) attaches
 * to the nearest road within {@link OFF_ROAD_SNAP_M}, and to any other road
 * nearly as close. A travel direction relative to a way means nothing for such
 * a node, so it applies both ways; an undirected stop sign between two roads
 * cannot be placed and is dropped.
 */
function resolveOffRoad(
  type: RoadAlertType,
  tags: Record<string, string>,
  position: LngLat,
  roads: readonly BoundedRoad[],
  index: OffRoadSpatialIndex | undefined,
): Placement[] {
  const [lng, lat] = position;
  const kx = Math.cos((lat * Math.PI) / 180) * METERS_PER_DEGREE_LNG_EQUATOR;
  const near: { roadIndex: number; way: Way & { coords: LngLat[] }; projection: LineProjection }[] =
    [];
  const consider = (roadIndex: number) => {
    const road = itemAt(roads, roadIndex, "bounded road");
    if (beyondSnapReach(road, position, kx)) return;
    const projection = nearestOnLine(road.way.coords, position, kx);
    if (projection.distance <= OFF_ROAD_SNAP_M) {
      near.push({ roadIndex, way: road.way, projection });
    }
  };

  if (
    !index ||
    !Number.isFinite(lng) ||
    !Number.isFinite(lat) ||
    Math.abs(lat) > OFF_ROAD_GRID_MAX_LAT ||
    Math.abs(lng) > OFF_ROAD_GRID_MAX_LNG
  ) {
    for (let i = 0; i < roads.length; i++) consider(i);
  } else {
    if (index.stamp === 0x7fffffff) {
      index.seen.fill(0);
      index.stamp = 1;
    } else {
      index.stamp++;
    }
    const stamp = index.stamp;
    const seen = index.seen;
    const reach = OFF_ROAD_SNAP_M + 2;
    const dLng = reach / kx;
    const dLat = reach / METERS_PER_DEGREE_LAT;
    const minCx = Math.floor((lng - dLng) / OFF_ROAD_GRID_CELL_DEG);
    const maxCx = Math.floor((lng + dLng) / OFF_ROAD_GRID_CELL_DEG);
    const minCy = Math.floor((lat - dLat) / OFF_ROAD_GRID_CELL_DEG);
    const maxCy = Math.floor((lat + dLat) / OFF_ROAD_GRID_CELL_DEG);
    for (let cy = minCy; cy <= maxCy; cy++) {
      for (let cx = minCx; cx <= maxCx; cx++) {
        const bucket = index.cells.get(offRoadGridKey(cx, cy));
        if (!bucket) continue;
        for (const roadIndex of bucket) {
          if (seen[roadIndex] === stamp) continue;
          seen[roadIndex] = stamp;
          consider(roadIndex);
        }
      }
    }
    for (const roadIndex of index.overflow) {
      if (seen[roadIndex] === stamp) continue;
      seen[roadIndex] = stamp;
      consider(roadIndex);
    }
  }

  near.sort((a, b) => a.projection.distance - b.projection.distance || a.roadIndex - b.roadIndex);
  const nearest = near[0]?.projection.distance;
  if (nearest === undefined) return [];
  const candidates = near.filter(
    ({ projection }) => projection.distance <= nearest + OFF_ROAD_TIE_M,
  );
  const allWay = isSign(type) && (tags.stop === "all" || explicitDirection(tags, type) === "both");
  if (isSign(type) && !allWay && candidates.length > 1) return [];
  return candidates.map(({ way, projection }) => ({
    way,
    flags: { forward: true, backward: true },
    anchorAlong: alongLine(way, projection),
    anchor: projection.point,
  }));
}

/** A road with geometry and the lon/lat box enclosing it. */
interface BoundedRoad {
  way: Way & { coords: LngLat[] };
  minLng: number;
  minLat: number;
  maxLng: number;
  maxLat: number;
}

function withBounds(way: Way & { coords: LngLat[] }): BoundedRoad {
  let minLng = Number.POSITIVE_INFINITY;
  let minLat = Number.POSITIVE_INFINITY;
  let maxLng = Number.NEGATIVE_INFINITY;
  let maxLat = Number.NEGATIVE_INFINITY;
  for (const [lng, lat] of way.coords) {
    if (lng < minLng) minLng = lng;
    if (lng > maxLng) maxLng = lng;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }
  return { way, minLng, minLat, maxLng, maxLat };
}

/**
 * Whether `road` certainly lies farther than {@link OFF_ROAD_SNAP_M} from
 * `position` in the frame {@link nearestOnLine} measures in. Every point of the
 * road lies inside its box, so its distance on either axis is at least the
 * position's gap to the box on that axis; a metre of margin absorbs rounding.
 * A NaN coordinate compares false and leaves the road to the full projection.
 */
function beyondSnapReach(road: BoundedRoad, position: LngLat, kx: number): boolean {
  const reach = OFF_ROAD_SNAP_M + 1;
  const [lng, lat] = position;
  const gapLng = Math.max(road.minLng - lng, lng - road.maxLng);
  const gapLat = Math.max(road.minLat - lat, lat - road.maxLat);
  return gapLng * kx > reach || gapLat * METERS_PER_DEGREE_LAT > reach;
}

/**
 * Map the Overpass answer of {@link buildNavigationAlertsQuery} to hazards with
 * their applicable roads. Hazards on no applicable road, speed bumps that are
 * not vertical devices and level crossings of inactive railways are dropped.
 */
export function mapAlertElements(elements: readonly AlertOverpassElement[]): RawRoadAlert[] {
  const alertNodes: AlertOverpassElement[] = [];
  const ways = new Map<number, Way>();
  for (const element of elements) {
    if (element.type === "node") {
      if (element.lat !== undefined && element.lon !== undefined) alertNodes.push(element);
      continue;
    }
    if (element.type !== "way" || !element.nodes || element.nodes.length < 2) continue;
    const coords = toCoords(element);
    const existing = ways.get(element.id);
    if (existing?.coords && !coords) continue;
    ways.set(element.id, {
      id: element.id,
      tags: element.tags ?? {},
      nodes: element.nodes,
      ...(coords ? { coords } : {}),
    });
  }

  const waysByNode = new Map<number, Way[]>();
  for (const way of ways.values()) {
    for (const nodeId of way.nodes) {
      const list = waysByNode.get(nodeId);
      if (!list) waysByNode.set(nodeId, [way]);
      else if (list[list.length - 1] !== way) list.push(way);
    }
  }
  const roadsWithGeometry = [...ways.values()].filter(carriesTraffic);
  let boundedRoads: BoundedRoad[] | undefined;
  let offRoadIndex: OffRoadSpatialIndex | undefined;
  const offRoadLookup = (): {
    roads: BoundedRoad[];
    index: OffRoadSpatialIndex | undefined;
  } => {
    if (!boundedRoads) {
      boundedRoads = roadsWithGeometry.map(withBounds);
      if (boundedRoads.length > OFF_ROAD_GRID_THRESHOLD) {
        offRoadIndex = buildOffRoadIndex(boundedRoads);
      }
    }
    return { roads: boundedRoads, index: offRoadIndex };
  };

  const out: RawRoadAlert[] = [];
  for (const node of alertNodes) {
    const tags = node.tags ?? {};
    const type = alertType(tags);
    if (!type || node.lat === undefined || node.lon === undefined) continue;
    const attached = waysByNode.get(node.id) ?? [];
    if (type === "railway_crossing") {
      const rails = attached.flatMap((way) =>
        way.tags.railway && !way.tags.highway ? [way.tags.railway] : [],
      );
      if (rails.length > 0 && rails.every((railway) => INACTIVE_RAILWAY.has(railway))) {
        continue;
      }
    }
    const parents = attached.filter(carriesTraffic);
    // A hazard on a footway alone (say a level crossing mapped on the path) is
    // still not beside a road, so it is not placed on one either.
    if (parents.length === 0 && attached.some((way) => way.tags.highway)) continue;
    const placements =
      parents.length > 0
        ? resolveOnRoad(type, tags, node.id, parents, waysByNode)
        : (() => {
            const { roads: offRoadRoads, index } = offRoadLookup();
            return resolveOffRoad(type, tags, [node.lon, node.lat], offRoadRoads, index);
          })();

    const roads: RoadAlertRoad[] = [];
    for (const placement of placements) {
      if (!placement.flags.forward && !placement.flags.backward) continue;
      const { line, anchorIndex } = sliceAround(
        placement.way,
        placement.anchorAlong,
        placement.anchor,
      );
      roads.push({ wayId: placement.way.id, line, anchorIndex, ...placement.flags });
    }
    if (roads.length === 0) continue;

    const speedLimitKmh = type === "speed_camera" ? parseMaxspeedKmh(tags.maxspeed) : undefined;
    out.push({
      id: `${type}:${node.id}`,
      type,
      lat: node.lat,
      lng: node.lon,
      ...(speedLimitKmh ? { speedLimitKmh } : {}),
      roads,
    });
  }
  return out;
}

function toCoords(element: AlertOverpassElement): LngLat[] | undefined {
  const geometry = element.geometry;
  if (!geometry || geometry.length !== element.nodes?.length) return undefined;
  const coords: LngLat[] = [];
  for (const point of geometry) {
    if (!point) return undefined;
    coords.push([point.lon, point.lat]);
  }
  return coords;
}

function cumulative(coords: LngLat[]): number[] {
  const n = coords.length;
  const cum = new Array<number>(n);
  cum[0] = 0;
  let total = 0;
  for (let i = 1; i < n; i++) {
    total += haversineDistance(
      itemAt(coords, i - 1, "way vertex"),
      itemAt(coords, i, "way vertex"),
    );
    cum[i] = total;
  }
  return cum;
}

function wayCumulative(way: Way & { coords: LngLat[] }): number[] {
  way.cum ??= cumulative(way.coords);
  return way.cum;
}

function wayUnrolled(way: Way & { coords: LngLat[] }): {
  coords: LngLat[];
  cum: number[];
  perimeter: number;
} {
  if (!way.unrolled) {
    const baseCum = wayCumulative(way);
    const n = way.coords.length;
    const perimeter = numberAt(baseCum, n - 1);
    const tail = way.coords.slice(1);
    const coords = [...way.coords, ...tail, ...tail];
    const loopSteps = n - 1;
    const cum = new Array<number>(n + 2 * loopSteps);
    for (let i = 0; i < n; i++) cum[i] = numberAt(baseCum, i);
    const segLens = new Array<number>(loopSteps);
    let total = perimeter;
    for (let j = 0; j < loopSteps; j++) {
      const idx = n + j;
      const dist = haversineDistance(
        itemAt(coords, idx - 1, "way vertex"),
        itemAt(coords, idx, "way vertex"),
      );
      segLens[j] = dist;
      total += dist;
      cum[idx] = total;
    }
    for (let j = 0; j < loopSteps; j++) {
      total += numberAt(segLens, j);
      cum[n + loopSteps + j] = total;
    }
    way.unrolled = { coords, cum, perimeter };
  }
  return way.unrolled;
}

const METERS_PER_DEGREE_LAT = 110_574;
const METERS_PER_DEGREE_LNG_EQUATOR = 111_320;

interface LineProjection {
  distance: number;
  /** Index of the segment holding the nearest point, and the fraction along it. */
  segment: number;
  t: number;
  point: LngLat;
}

const OFF_ROAD_SNAP_LIMIT_SQ = (OFF_ROAD_SNAP_M + 1e-6) * (OFF_ROAD_SNAP_M + 1e-6);

/**
 * Nearest point of a polyline to `position`, in a local equirectangular frame
 * centred on `position` whose metres per degree of longitude are `kx`.
 * Segments farther than {@link OFF_ROAD_SNAP_M} on either axis cannot win a
 * snap and are skipped before projection.
 */
function nearestOnLine(coords: LngLat[], position: LngLat, kx: number): LineProjection {
  const ky = METERS_PER_DEGREE_LAT;
  const posLng = position[0];
  const posLat = position[1];
  const reach = OFF_ROAD_SNAP_M + 1;
  const first = itemAt(coords, 0, "way vertex");
  let ax = (first[0] - posLng) * kx;
  let ay = (first[1] - posLat) * ky;
  let bestDistance = Number.POSITIVE_INFINITY;
  let bestDistSq = OFF_ROAD_SNAP_LIMIT_SQ;
  let bestSegment = 0;
  let bestT = 0;
  for (let i = 0; i < coords.length - 1; i++) {
    const b = itemAt(coords, i + 1, "way vertex");
    const bx = (b[0] - posLng) * kx;
    const by = (b[1] - posLat) * ky;
    if (
      (ax > reach && bx > reach) ||
      (ax < -reach && bx < -reach) ||
      (ay > reach && by > reach) ||
      (ay < -reach && by < -reach)
    ) {
      ax = bx;
      ay = by;
      continue;
    }
    const dx = bx - ax;
    const dy = by - ay;
    const lengthSquared = dx * dx + dy * dy;
    const t =
      lengthSquared > 0 ? Math.min(1, Math.max(0, -(ax * dx + ay * dy) / lengthSquared)) : 0;
    const px = ax + t * dx;
    const py = ay + t * dy;
    const distSq = px * px + py * py;
    if (!(distSq > bestDistSq * (1 + 1e-12))) {
      const distance = Math.hypot(px, py);
      if (distance < bestDistance) {
        bestDistance = distance;
        bestDistSq = distance * distance;
        bestSegment = i;
        bestT = t;
      }
    }
    ax = bx;
    ay = by;
  }
  const point: LngLat =
    bestDistance < Number.POSITIVE_INFINITY
      ? (() => {
          const a = itemAt(coords, bestSegment, "way vertex");
          const b = itemAt(coords, bestSegment + 1, "way vertex");
          return [a[0] + bestT * (b[0] - a[0]), a[1] + bestT * (b[1] - a[1])];
        })()
      : first;
  return { distance: bestDistance, segment: bestSegment, t: bestT, point };
}

/** Distance along the polyline, from its start, to a projection onto it. */
function alongLine(way: Way & { coords: LngLat[] }, { segment, t }: LineProjection): number {
  const cum = wayCumulative(way);
  const start = numberAt(cum, segment);
  return start + t * (numberAt(cum, segment + 1) - start);
}

const round7 = (value: number): number => Math.round(value * 1e7) / 1e7;

/** Smallest index `i` in `[0, cum.length]` with `cum[i] > value` (for monotonic `cum`). */
function upperBound(cum: readonly number[], value: number): number {
  let lo = 0;
  let hi = cum.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (numberAt(cum, mid) <= value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * The part of a way within {@link ROAD_CONTEXT_REACH_M} of `anchorAlong`,
 * clipped at interpolated end points, with the anchor as one of its vertices.
 * A closed way (a roundabout) continues through its closing node, so it is
 * unrolled to reach either side of an anchor at or near that node.
 */
function sliceAround(
  way: Way & { coords: LngLat[] },
  wayAnchorAlong: number,
  anchor: LngLat,
): { line: LngLat[]; anchorIndex: number } {
  const closed = isClosed(way);
  let coords: LngLat[];
  let cum: number[];
  let perimeter: number;
  if (closed) {
    const unrolled = wayUnrolled(way);
    coords = unrolled.coords;
    cum = unrolled.cum;
    perimeter = unrolled.perimeter;
  } else {
    coords = way.coords;
    cum = wayCumulative(way);
    perimeter = 0;
  }
  const anchorAlong = wayAnchorAlong + perimeter;
  const total = numberAt(cum, cum.length - 1);
  const start = Math.max(0, anchorAlong - ROAD_CONTEXT_REACH_M);
  const end = Math.min(total, anchorAlong + ROAD_CONTEXT_REACH_M);
  const monotonic = Number.isFinite(total) && anchorAlong >= 0 && anchorAlong <= total;
  const pointAt = (along: number): LngLat => {
    let i = 0;
    if (monotonic) {
      let lo = 0;
      let hi = cum.length - 2;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (numberAt(cum, mid + 1) < along) lo = mid + 1;
        else hi = mid;
      }
      i = lo;
    } else {
      while (i < cum.length - 2 && numberAt(cum, i + 1) < along) i++;
    }
    const from = numberAt(cum, i);
    const span = numberAt(cum, i + 1) - from;
    const t = span > 0 ? (along - from) / span : 0;
    const a = itemAt(coords, i, "way vertex");
    const b = itemAt(coords, i + 1, "way vertex");
    return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
  };

  const before: LngLat[] = [pointAt(start)];
  const after: LngLat[] = [];
  if (monotonic) {
    const first = upperBound(cum, start);
    for (let i = first; i < cum.length; i++) {
      const along = numberAt(cum, i);
      if (along >= end) break;
      if (along < anchorAlong) before.push(itemAt(coords, i, "way vertex"));
      else if (along > anchorAlong) after.push(itemAt(coords, i, "way vertex"));
    }
  } else {
    for (const [i, point] of coords.entries()) {
      const along = numberAt(cum, i);
      if (along > start && along < anchorAlong) before.push(point);
      else if (along > anchorAlong && along < end) after.push(point);
    }
  }
  after.push(pointAt(end));

  const line: LngLat[] = [];
  const push = (point: LngLat) => {
    const previous = line[line.length - 1];
    if (previous && haversineDistance(previous, point) < 0.05) return;
    line.push([round7(point[0]), round7(point[1])]);
  };
  for (const point of before) push(point);
  // The anchor replaces a coincident neighbour rather than duplicating it.
  const last = line[line.length - 1];
  if (last && haversineDistance(last, anchor) < 0.05) line.pop();
  line.push([round7(anchor[0]), round7(anchor[1])]);
  const anchorIndex = line.length - 1;
  for (const point of after) push(point);
  return { line, anchorIndex };
}
