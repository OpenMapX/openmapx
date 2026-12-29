import { isOverpassRuntimeLimit, type OverpassResponse } from "@openmapx/core";
import { convexHull, spanMeters } from "@openmapx/core/navigation";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import { diceSimilarity, haversineMeters } from "@openmapx/mobility-core/geo";
import type { MobilityResult } from "@openmapx/mobility-core/result";
import type {
  TransitStop,
  TransitStopArea,
  TransitStopAreaShape,
} from "@openmapx/mobility-core/transit";
import {
  isRailMode as isRail,
  buildStopAreaQuery as stopAreaOverpassQuery,
} from "./stop-area-query.js";

/**
 * Where a stop physically is, for deciding that a navigating rider reached it.
 *
 * A trip's stop is a quay id and one coordinate. On the map the same stop is a
 * platform (a node for a bus pole, a 400 m area for a train) inside a stop
 * place that groups every platform, stop position and station building. This
 * module finds both in OpenStreetMap:
 *
 *  - by identity first: German (and other IFOPT/DHID) quay ids such as
 *    `de:05334:1008:91:2` are tagged `ref:IFOPT` on the platform, the stop
 *    positions and the `stop_area` relation, so the match is exact;
 *  - then by platform code (`ref` / `local_ref`) inside that stop place;
 *  - then by the nearest platform for the vehicle, and stop places by name.
 *
 * Shapes leave buffers unapplied: a navigation engine widens them by the fix's
 * accuracy, and containment stays exact.
 */

type LngLat = [number, number];

export interface StopAreaQuery {
  stopId: string;
  lat: number;
  lng: number;
  name: string;
  platform?: string;
  mode: string;
}

const MODES = new Set([
  "bus",
  "rail",
  "subway",
  "tram",
  "ferry",
  "gondola",
  "funicular",
  "cable_car",
  "monorail",
]);

/** How far the nearest platform may be from the stop's point and still be its platform. */
const NEAREST_PLATFORM_METERS = { local: 25, rail: 40 } as const;
const BUFFER = {
  polygon: 3,
  /** Half a platform's width around a platform drawn as a line. */
  line: 4,
  platformNode: { local: 12, rail: 25 },
  stopPosition: 10,
  station: 10,
  feedStation: { local: 15, rail: 30 },
} as const;
/** A stop place wider than this is a mapping error, not a station. */
const MAX_STATION_SPAN_METERS = 1500;
const MIN_NAME_SIMILARITY = 0.6;

/** Validates the lookup's query; null when it cannot describe a stop. */
export function parseStopAreaQuery(
  stopId: string,
  query: Record<string, string | undefined>,
): StopAreaQuery | null {
  const lat = Number(query.lat);
  const lng = Number(query.lng);
  const name = (query.name ?? "").trim();
  const platform = query.platform?.trim();
  const mode = query.mode ?? "";
  if (!stopId || stopId.length > 256) return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180)
    return null;
  if (name.length > 200 || (platform && platform.length > 32) || !MODES.has(mode)) return null;
  return { stopId, lat, lng, name, ...(platform ? { platform } : {}), mode };
}

/**
 * Cache identity: the stop id with the position and platform the request
 * claimed, so a request carrying a wrong position cannot answer for everyone
 * else asking about the same id.
 */
export function stopAreaCacheKey(query: StopAreaQuery): string {
  return [
    "stop-area:v1",
    query.stopId,
    query.lat.toFixed(4),
    query.lng.toFixed(4),
    query.platform ?? "",
    query.mode,
    // Names decide the stop place where the id does not.
    normaliseName(query.name)[0] ?? "",
  ].join(":");
}

export interface IfoptId {
  /** The full id as given, e.g. `de:05334:1008:91:2`. */
  id: string;
  /** Country, district and stop place: `de:05334:1008`. */
  stopPlace: string;
  /** The stop place's area (a platform shared by two tracks): `de:05334:1008:91`. */
  area: string | null;
}

/**
 * The IFOPT/DHID id inside a feed stop id such as
 * `mo:de-DELFI_de:05334:1008:91:2`, or null when the id is not one.
 */
export function ifoptOf(stopId: string): IfoptId | null {
  const [, id] = /([a-z]{2}:\d+:[^:_\s]+(?::[^:_\s]+){0,2})$/i.exec(stopId) ?? [];
  if (id === undefined) return null;
  const parts = id.split(":");
  return {
    id,
    stopPlace: parts.slice(0, 3).join(":"),
    area: parts.length === 5 ? parts.slice(0, 4).join(":") : null,
  };
}

export { buildStopAreaQuery as stopAreaOverpassQuery } from "./stop-area-query.js";

interface GeometryPoint {
  lat: number;
  lon: number;
}

interface RawElement {
  type: "node" | "way" | "relation";
  id: number;
  lat?: number;
  lon?: number;
  tags?: Record<string, string>;
  geometry?: GeometryPoint[];
  members?: Array<{ type: string; ref: number; role?: string; geometry?: GeometryPoint[] }>;
}

interface Feature {
  key: string;
  tags: Record<string, string>;
  /** Geometry pieces, without buffers. */
  pieces: Array<{ type: "point" | "line" | "polygon"; coordinates: LngLat[] }>;
}

const lngLat = (p: GeometryPoint): LngLat => [p.lon, p.lat];

function closed(coords: LngLat[]): boolean {
  const a = coords[0];
  const b = coords.at(-1);
  if (coords.length < 4 || !a || !b) return false;
  return a[0] === b[0] && a[1] === b[1];
}

function wayPiece(
  coords: LngLat[],
  tags: Record<string, string>,
): { type: "point" | "line" | "polygon"; coordinates: LngLat[] } {
  if (coords.length < 2) return { type: "point", coordinates: coords };
  // A closed platform outline is an area unless it says otherwise.
  const area = closed(coords) && tags.area !== "no";
  return area
    ? { type: "polygon", coordinates: coords.slice(0, -1) }
    : { type: "line", coordinates: coords };
}

function toFeature(element: RawElement): Feature | null {
  const tags = element.tags ?? {};
  const key = `${element.type}/${element.id}`;
  if (element.type === "node" && element.lat !== undefined && element.lon !== undefined) {
    return { key, tags, pieces: [{ type: "point", coordinates: [[element.lon, element.lat]] }] };
  }
  if (element.type === "way" && element.geometry && element.geometry.length > 0) {
    return { key, tags, pieces: [wayPiece(element.geometry.map(lngLat), tags)] };
  }
  if (element.type === "relation" && tags.public_transport !== "stop_area") {
    const pieces = (element.members ?? [])
      .filter((member) => member.geometry && member.geometry.length > 0)
      .map((member) => wayPiece((member.geometry ?? []).map(lngLat), tags));
    return pieces.length > 0 ? { key, tags, pieces } : null;
  }
  return null;
}

const isPlatform = (tags: Record<string, string>) =>
  tags.public_transport === "platform" ||
  tags.railway === "platform" ||
  tags.highway === "platform" ||
  tags.highway === "bus_stop";

const isStopPosition = (tags: Record<string, string>) =>
  tags.public_transport === "stop_position" ||
  tags.railway === "tram_stop" ||
  tags.railway === "stop";

/** Whether a platform serves this kind of vehicle, as far as its tags say. */
function servesMode(tags: Record<string, string>, mode: string): boolean {
  const yes = (key: string) => tags[key] === "yes";
  const train = yes("train");
  const subway = yes("subway");
  const lightRail = yes("light_rail");
  const tram = yes("tram");
  const bus = yes("bus") || yes("coach") || yes("trolleybus");
  // Vehicle keys say it outright; `railway=platform` alone is any rail vehicle.
  if (train || subway || lightRail || tram || bus) {
    if (mode === "rail") return train || lightRail;
    if (mode === "subway" || mode === "monorail") return subway || lightRail || train;
    if (mode === "tram") return tram || lightRail;
    if (mode === "bus") return bus;
    return true;
  }
  if (tags.highway === "bus_stop") return mode === "bus";
  if (tags.railway === "tram_stop") return mode === "tram";
  if (tags.railway === "platform") return mode !== "bus";
  return true;
}

const EMPTY_STRINGS: readonly string[] = [];

function parseIfoptTags(raw: string): readonly string[] {
  const parts = raw.split(";");
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const id = (parts[i] as string).trim().toLowerCase();
    if (id) out.push(id);
  }
  return out.length > 0 ? out : EMPTY_STRINGS;
}

function refTokens(tags: Record<string, string>): string[] {
  return [tags.local_ref, tags.ref, tags["railway:track_ref"]]
    .flatMap((value) => (value ?? "").split(/[;/,]/))
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);
}

/** "Gleis 7", "Gl. 7", "Pl. H.2" → "7", "h.2"; equal codes compare equal. */
function normalisePlatformCode(code: string): string {
  return code
    .trim()
    .toLowerCase()
    .replace(/^(gleis|gl\.?|platform|pl\.?|bstg\.?|bahnsteig|track|quai|voie)\s*/, "");
}

/** Station-name abbreviations, so "Köln Hbf" and "Köln Hauptbahnhof" compare equal. */
const NAME_ABBREVIATIONS: Record<string, string> = {
  hbf: "hauptbahnhof",
  bhf: "bahnhof",
  bf: "bahnhof",
  str: "strasse",
  pl: "platz",
};

/** Lowercased, punctuation-free, abbreviations spelled out, with any leading "City, " dropped. */
function normaliseName(name: string): string[] {
  const plain = (value: string) =>
    value
      .toLowerCase()
      .replace(/ß/g, "ss")
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim()
      .split(" ")
      .map((word) => NAME_ABBREVIATIONS[word] ?? word.replace(/strasse$|str$/, "strasse"))
      .join(" ");
  const full = plain(name);
  const comma = name.lastIndexOf(",");
  const local = comma >= 0 ? plain(name.slice(comma + 1)) : full;
  return [...new Set([full, local])].filter(Boolean);
}

function featureDistance(feature: Feature, point: LngLat): number {
  let best = Number.POSITIVE_INFINITY;
  for (const piece of feature.pieces) {
    for (const [lng, lat] of piece.coordinates) {
      best = Math.min(best, haversineMeters(point[1], point[0], lat, lng));
    }
  }
  return best;
}

function platformShapes(feature: Feature, mode: string): TransitStopAreaShape[] {
  const nodeBuffer = isRail(mode) ? BUFFER.platformNode.rail : BUFFER.platformNode.local;
  return feature.pieces.flatMap((piece): TransitStopAreaShape[] => {
    if (piece.type === "point") {
      const [point] = piece.coordinates;
      return point ? [{ type: "point", coordinates: point, bufferMeters: nodeBuffer }] : [];
    }
    return piece.type === "line"
      ? [{ type: "line", coordinates: piece.coordinates, bufferMeters: BUFFER.line }]
      : [{ type: "polygon", coordinates: piece.coordinates, bufferMeters: BUFFER.polygon }];
  });
}

function stopPositionShapes(feature: Feature): TransitStopAreaShape[] {
  return feature.pieces.flatMap((piece): TransitStopAreaShape[] => {
    const [point] = piece.coordinates;
    return piece.type === "point" && point
      ? [{ type: "point", coordinates: point, bufferMeters: BUFFER.stopPosition }]
      : [];
  });
}

/** Most shapes and points a stop area may carry, as the mobile package accepts. */
const MAX_SHAPES = 64;
const MAX_SHAPE_POINTS = 2000;

/** Drops shapes a consumer could not take, and keeps the count bounded. */
function boundShapes(shapes: TransitStopAreaShape[]): TransitStopAreaShape[] {
  return shapes
    .filter((shape) =>
      shape.type === "point"
        ? true
        : shape.coordinates.length >= (shape.type === "line" ? 2 : 3) &&
          shape.coordinates.length <= MAX_SHAPE_POINTS,
    )
    .slice(0, MAX_SHAPES);
}

/** A hull around points, as a station area; null when degenerate or implausibly wide. */
function hullShape(points: LngLat[], bufferMeters: number): TransitStopAreaShape | null {
  if (points.length === 0) return null;
  const hull = convexHull(points);
  if (spanMeters(hull) > MAX_STATION_SPAN_METERS) return null;
  const [only] = hull;
  if (hull.length === 1 && only) return { type: "point", coordinates: only, bufferMeters };
  if (hull.length === 2) return { type: "line", coordinates: hull, bufferMeters };
  return { type: "polygon", coordinates: hull, bufferMeters };
}

/** Derives the stop's platform and stop place from one Overpass answer. */
export function deriveStopAreaFromOsm(
  query: StopAreaQuery,
  response: OverpassResponse,
): TransitStopArea | null {
  const elements = response.elements as unknown as RawElement[];
  const features = new Map<string, Feature>();
  const stopAreas: RawElement[] = [];
  for (const element of elements) {
    if (element.type === "relation" && element.tags?.public_transport === "stop_area") {
      stopAreas.push(element);
      continue;
    }
    const feature = toFeature(element);
    if (feature && !features.has(feature.key)) features.set(feature.key, feature);
  }

  const memberCache = new Map<RawElement, Feature[]>();
  const membersOf = (relation: RawElement): Feature[] => {
    let cached = memberCache.get(relation);
    if (cached === undefined) {
      cached = [];
      const members = relation.members;
      if (members) {
        for (let i = 0; i < members.length; i++) {
          const member = members[i];
          if (!member) continue;
          const feature = features.get(`${member.type}/${member.ref}`);
          if (feature !== undefined) cached.push(feature);
        }
      }
      memberCache.set(relation, cached);
    }
    return cached;
  };

  const ifoptCache = new Map<string, readonly string[]>();
  const ifoptTags = (tags: Record<string, string> | undefined): readonly string[] => {
    const raw = tags?.["ref:IFOPT"];
    if (!raw) return EMPTY_STRINGS;
    let cached = ifoptCache.get(raw);
    if (cached === undefined) {
      cached = parseIfoptTags(raw);
      ifoptCache.set(raw, cached);
    }
    return cached;
  };

  let queryNames: string[] | null = null;
  const nameMatchCache = new Map<string, boolean>();
  const getQueryNames = (): string[] => {
    if (queryNames !== null) return queryNames;
    if (!query.name) {
      queryNames = [];
      return queryNames;
    }
    const seen = new Set<string>();
    const spellings = [query.name, ...query.name.split(" / ")];
    for (const spelling of spellings) {
      for (const norm of normaliseName(spelling)) {
        seen.add(norm);
      }
    }
    queryNames = [...seen];
    return queryNames;
  };
  const valueMatchesQueryName = (value: string, targets: readonly string[]): boolean => {
    const cached = nameMatchCache.get(value);
    if (cached !== undefined) return cached;
    const lefts = normaliseName(value);
    let matchedName = false;
    for (let i = 0; i < lefts.length && !matchedName; i++) {
      const left = lefts[i] as string;
      for (let j = 0; j < targets.length; j++) {
        const right = targets[j] as string;
        if (left === right || diceSimilarity(left, right) >= MIN_NAME_SIMILARITY) {
          matchedName = true;
          break;
        }
      }
    }
    nameMatchCache.set(value, matchedName);
    return matchedName;
  };
  const carriesQueryName = (tags: Record<string, string> | undefined): boolean => {
    if (!tags) return false;
    const targets = getQueryNames();
    if (targets.length === 0) return false;
    for (const key in tags) {
      if (!Object.hasOwn(tags, key)) continue;
      if (key !== "name" && !key.startsWith("name:")) continue;
      const value = tags[key];
      if (!value) continue;
      if (valueMatchesQueryName(value, targets)) return true;
    }
    return false;
  };

  const point: LngLat = [query.lng, query.lat];
  const ifopt = ifoptOf(query.stopId);
  const quay = ifopt?.id.toLowerCase();
  const all = [...features.values()];
  const platforms = all.filter((f) => isPlatform(f.tags));

  // The platform: by identity, by the platform's own area id, by code, then nearest.
  let matched = quay ? platforms.filter((f) => ifoptTags(f.tags).includes(quay)) : [];
  if (matched.length === 0 && ifopt?.area) {
    const area = ifopt.area.toLowerCase();
    matched = platforms.filter((f) => ifoptTags(f.tags).includes(area));
  }

  // The stop place: the relation holding the platform, else one carrying or
  // holding the stop place's id, else one by name.
  const stopPlace = ifopt?.stopPlace.toLowerCase();
  const stopPlacePrefix = stopPlace !== undefined ? `${stopPlace}:` : "";
  const belongsToStopPlace = (f: Feature) => {
    if (stopPlace === undefined) return false;
    const ids = ifoptTags(f.tags);
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i] as string;
      if (id === stopPlace || id.startsWith(stopPlacePrefix)) return true;
    }
    return false;
  };
  let places: RawElement[] = [];
  if (matched.length > 0 && stopAreas.length > 0) {
    const matchedSet = matched.length === 1 ? null : new Set(matched);
    const singleMatched = matched.length === 1 ? matched[0] : null;
    places = stopAreas.filter((relation) =>
      membersOf(relation).some((member) =>
        matchedSet ? matchedSet.has(member) : member === singleMatched,
      ),
    );
  }
  if (places.length === 0 && stopPlace && stopAreas.length > 0) {
    places = stopAreas.filter(
      (relation) =>
        ifoptTags(relation.tags).includes(stopPlace) ||
        membersOf(relation).some(belongsToStopPlace),
    );
  }
  if (places.length === 0 && query.name && stopAreas.length > 0) {
    places = stopAreas.filter((relation) => carriesQueryName(relation.tags));
  }
  const placeMembers = places.flatMap(membersOf);
  // Without a stop place relation, the transit features that share the stop's
  // id or name are its stop place: the two poles of a bus stop, say.
  const stationFeatures =
    placeMembers.length > 0
      ? placeMembers
      : all.filter(
          (f) =>
            (isPlatform(f.tags) || isStopPosition(f.tags)) &&
            (belongsToStopPlace(f) || carriesQueryName(f.tags)),
        );

  if (matched.length === 0 && query.platform) {
    const code = normalisePlatformCode(query.platform);
    matched = stationFeatures.filter(
      (f) =>
        (isPlatform(f.tags) || isStopPosition(f.tags)) &&
        servesMode(f.tags, query.mode) &&
        refTokens(f.tags).some((token) => normalisePlatformCode(token) === code),
    );
  }
  // A stop-place id, or a train with no track given, names the station, not a
  // platform: guessing the nearest one would send the rider to the wrong track.
  const stationLevel =
    (ifopt !== null && ifopt.id.split(":").length <= 3) || (isRail(query.mode) && !query.platform);
  if (matched.length === 0 && !stationLevel) {
    const limit = isRail(query.mode) ? NEAREST_PLATFORM_METERS.rail : NEAREST_PLATFORM_METERS.local;
    let nearest: Feature | null = null;
    let nearestDistance = Number.POSITIVE_INFINITY;
    for (let i = 0; i < platforms.length; i++) {
      const f = platforms[i] as Feature;
      if (!servesMode(f.tags, query.mode)) continue;
      const distance = featureDistance(f, point);
      if (distance <= limit && distance < nearestDistance) {
        nearest = f;
        nearestDistance = distance;
      }
    }
    if (nearest) matched = [nearest];
  }

  const platform: TransitStopAreaShape[] = matched.flatMap((f) =>
    isPlatform(f.tags) ? platformShapes(f, query.mode) : stopPositionShapes(f),
  );
  if (quay) {
    for (const f of all) {
      if (isStopPosition(f.tags) && ifoptTags(f.tags).includes(quay)) {
        platform.push(...stopPositionShapes(f));
      }
    }
  }

  const stationPoints = [...stationFeatures, ...matched].flatMap((f) =>
    f.pieces.flatMap((piece) => piece.coordinates),
  );
  const hull = stationFeatures.length >= 2 ? hullShape(stationPoints, BUFFER.station) : null;
  const station = hull ? [hull] : [];

  const bounded = boundShapes(platform);
  if (bounded.length === 0 && station.length === 0) return null;
  return { stopId: query.stopId, platform: bounded, station, source: "osm" };
}

/**
 * The stop place as the timetable groups it: a hull around the platforms that
 * share the stop's parent station. Used where OpenStreetMap had no stop place.
 */
export function stopAreaFromSiblings(
  query: StopAreaQuery,
  siblings: ReadonlyArray<{ lat: number; lng: number }>,
): TransitStopArea | null {
  let hasDistinct = false;
  for (let i = 0; i < siblings.length; i++) {
    const stop = siblings[i] as { lat: number; lng: number };
    const sameLng = stop.lng === query.lng || (Number.isNaN(stop.lng) && Number.isNaN(query.lng));
    const sameLat = stop.lat === query.lat || (Number.isNaN(stop.lat) && Number.isNaN(query.lat));
    if (!sameLng || !sameLat) {
      hasDistinct = true;
      break;
    }
  }
  if (!hasDistinct) return null;
  const points: LngLat[] = [
    [query.lng, query.lat],
    ...siblings.map((stop): LngLat => [stop.lng, stop.lat]),
  ];
  const buffer = isRail(query.mode) ? BUFFER.feedStation.rail : BUFFER.feedStation.local;
  const hull = hullShape(points, buffer);
  return hull ? { stopId: query.stopId, platform: [], station: [hull], source: "feed" } : null;
}

export const OSM_ATTRIBUTION: Attribution = {
  sourceId: "openstreetmap",
  name: "OpenStreetMap contributors",
  url: "https://www.openstreetmap.org/copyright",
  licensing: {
    version: 1,
    bindings: [
      {
        scope: "data",
        subject: "Data",
        license: {
          kind: "spdx",
          expression: "ODbL-1.0",
          url: "https://opendatacommons.org/licenses/odbl/1-0/",
        },
      },
    ],
  } as const,
  attributionText: "© OpenStreetMap contributors",
};

export interface StopAreaSources {
  overpass: (query: string) => Promise<OverpassResponse>;
  /** The stop's sibling platforms under its parent station, from the timetable. */
  siblings: (stopId: string) => Promise<MobilityResult<TransitStop[]>>;
}

export interface ResolvedStopArea {
  area: TransitStopArea | null;
  attributions: Attribution[];
  /** False when a source failed, so the answer may be worse than next time's. */
  complete: boolean;
}

/**
 * OpenStreetMap first; where it knows no stop place, the timetable's grouping
 * of platforms under one parent station fills it in.
 */
export async function resolveStopArea(
  query: StopAreaQuery,
  sources: StopAreaSources,
): Promise<ResolvedStopArea> {
  let complete = true;
  let osm: TransitStopArea | null = null;
  // The instance that answered: a public one under its own source, a
  // self-hosted engine as OpenStreetMap.
  let osmAttributions: Attribution[] = [OSM_ATTRIBUTION];
  try {
    const answer = await sources.overpass(stopAreaOverpassQuery(query));
    if (isOverpassRuntimeLimit(answer.remark)) complete = false;
    osm = deriveStopAreaFromOsm(query, answer);
    if (answer.contributors) osmAttributions = [...answer.contributors];
  } catch {
    complete = false;
  }
  if (osm && osm.station.length > 0) {
    return { area: osm, attributions: osmAttributions, complete };
  }

  let feed: TransitStopArea | null = null;
  let feedAttributions: Attribution[] = [];
  try {
    const siblings = await sources.siblings(query.stopId);
    feed = stopAreaFromSiblings(query, siblings.data ?? []);
    feedAttributions = siblings.attributions ?? [];
  } catch {
    complete = false;
  }

  if (osm && feed) {
    return {
      area: { ...osm, station: feed.station },
      attributions: [...osmAttributions, ...feedAttributions],
      complete,
    };
  }
  if (osm) return { area: osm, attributions: osmAttributions, complete };
  return { area: feed, attributions: feed ? feedAttributions : [], complete };
}
