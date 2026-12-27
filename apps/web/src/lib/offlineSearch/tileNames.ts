import { VectorTile, type VectorTileFeature } from "@mapbox/vector-tile";
import { coordinateId, fameFromLanguages, type LngLat } from "@openmapx/core";
import { locales } from "@openmapx/i18n/locale";
import { PbfReader } from "pbf";
import { LOCAL_SCRIPT_NAME_KEY, labelNameKeys } from "../labelNames";

export interface TileAddress {
  z: number;
  x: number;
  y: number;
}

/** A named thing on the map, as an OpenMapTiles tile describes it. */
export interface TileName {
  /** `osm:way/123`, or the position of a street, whose pieces share no OSM element. */
  id: string;
  type: "region" | "poi" | "street";
  /** `key/value`, as the geocoders and the basemap's own POIs report it. */
  rawCategory: string;
  coordinates: LngLat;
  /** The tile's name properties the map can show: `name`, then the others where they differ. */
  names: Record<string, string>;
  /** How widely known it is, 0–1, from the number of languages that name it. */
  fame: number;
}

/** What kind of place a tile says a point is: `fast_food/food_court`, `place_of_worship/christian`. */
export interface TileKind {
  class: string;
  subclass: string;
}

/** A place of the `poi` layer, whose `names` can be empty. */
export interface TilePoi extends Pick<TileName, "id" | "coordinates" | "names"> {
  kind: TileKind;
}

export interface TileHouse {
  id: string;
  coordinates: LngLat;
}

type Properties = Record<string, unknown>;
type Point = readonly [number, number];

/** Layers whose features are named places; every other named layer is a line label. */
const PLACE_LAYERS: Readonly<
  Record<string, { type: TileName["type"]; category: (properties: Properties) => string }>
> = {
  place: { type: "region", category: (p) => `place/${p.class}` },
  poi: { type: "poi", category: (p) => (p.subclass ? `${p.class}/${p.subclass}` : `${p.class}`) },
  aerodrome_label: { type: "poi", category: () => "aeroway/aerodrome" },
  mountain_peak: { type: "poi", category: (p) => `natural/${p.class}` },
  water_name: { type: "poi", category: () => "natural/water" },
  park: { type: "poi", category: () => "leisure/nature_reserve" },
};
const PLACE_LAYER_ENTRIES = Object.entries(PLACE_LAYERS);
/** Named after the station or the subject they stand at, which has a name of its own. */
const SIGNPOSTS: ReadonlySet<unknown> = new Set(["subway_entrance", "board"]);
/** What a label on the map can show in any of the app's languages, the local name first. */
const NAME_KEY_PAIRS: ReadonlyArray<readonly [string, string]> = Array.from(
  new Set(["name", ...locales.flatMap(labelNameKeys), LOCAL_SCRIPT_NAME_KEY]),
  (key) => [key, key.replace("_", ":")] as const,
);
const STREET_LAYER = "transportation_name";
const HOUSE_LAYER = "housenumber";

/** Farthest a house may stand from the street its number belongs to. */
const MAX_HOUSE_DISTANCE_M = 100;
/**
 * A house on a corner can be mapped closer to the side street. It still counts
 * for the street asked for when that is at most this many times as far away.
 */
const CORNER_TOLERANCE = 2;
const EQUATOR_M = 40_075_016.7;

const OSM_KINDS: Readonly<Record<number, string>> = { 1: "node", 2: "way", 3: "relation" };

/** Planetiler numbers a feature `osmId × 10 + kind`. */
function osmId(feature: VectorTileFeature): string | undefined {
  const { id } = feature;
  if (typeof id !== "number" || !Number.isSafeInteger(id)) return undefined;
  const kind = OSM_KINDS[id % 10];
  return kind && `osm:${kind}/${Math.floor(id / 10)}`;
}

function toLngLat({ z, x, y }: TileAddress, extent: number, [px, py]: Point): LngLat {
  const size = 2 ** z;
  const mercator = Math.PI * (1 - (2 * (y + py / extent)) / size);
  const round = (degrees: number) => Math.round(degrees * 1e6) / 1e6;
  return [
    round(((x + px / extent) / size) * 360 - 180),
    round((Math.atan(Math.sinh(mercator)) * 180) / Math.PI),
  ];
}

function linesOf(feature: VectorTileFeature): Point[][] {
  return feature.loadGeometry().map((line) => line.map(({ x, y }): Point => [x, y]));
}

/**
 * The point of a label nearest the middle of the tile. Tiles repeat what lies
 * just outside their edge, so a feature without a point inside belongs to the
 * neighbour.
 */
function pointInside(feature: VectorTileFeature): Point | undefined {
  const { extent } = feature;
  const middle = extent / 2;
  let found = false;
  let bestX = 0;
  let bestY = 0;
  let bestDistSq = Number.POSITIVE_INFINITY;
  for (const line of feature.loadGeometry()) {
    let prevX = 0;
    let prevY = 0;
    for (let p = 0; p < line.length; p++) {
      const point = line[p];
      if (!point) continue;
      const { x, y } = point;
      if (x >= 0 && y >= 0 && x < extent && y < extent) {
        const dx = x - middle;
        const dy = y - middle;
        const distSq = dx * dx + dy * dy;
        if (distSq < bestDistSq) {
          bestDistSq = distSq;
          bestX = x;
          bestY = y;
          found = true;
        }
      }
      if (p > 0) {
        const mx = (prevX + x) / 2;
        const my = (prevY + y) / 2;
        if (mx >= 0 && my >= 0 && mx < extent && my < extent) {
          const dx = mx - middle;
          const dy = my - middle;
          const distSq = dx * dx + dy * dy;
          if (distSq < bestDistSq) {
            bestDistSq = distSq;
            bestX = mx;
            bestY = my;
            found = true;
          }
        }
      }
      prevX = x;
      prevY = y;
    }
  }
  return found ? [bestX, bestY] : undefined;
}

function namesOf(properties: Properties): Pick<TileName, "names" | "fame"> | undefined {
  const names: Record<string, string> = {};
  let hasNames = false;
  for (const [key, colonKey] of NAME_KEY_PAIRS) {
    const value = properties[key];
    if (typeof value !== "string" || !value) continue;
    // Tiles repeat the local name as `name_de`, and `name:de` in both spellings of the key.
    if (value !== names.name && value !== names[colonKey]) {
      names[key] = value;
      hasNames = true;
    }
  }
  if (!hasNames) return undefined;
  let languages = 0;
  for (const key in properties) {
    if (
      Object.hasOwn(properties, key) &&
      key.startsWith("name:") &&
      key !== "name:latin" &&
      key !== LOCAL_SCRIPT_NAME_KEY &&
      properties[key]
    ) {
      languages++;
    }
  }
  return { names, fame: Math.round(fameFromLanguages(languages) * 100) / 100 };
}

/** Every named place and street of one tile. */
export function readTileNames(bytes: Uint8Array, tile: TileAddress): TileName[] {
  const { layers } = new VectorTile(new PbfReader(bytes));
  const found: TileName[] = [];
  for (const [layerName, { type, category }] of PLACE_LAYER_ENTRIES) {
    const layer = layers[layerName];
    for (let i = 0; layer && i < layer.length; i++) {
      const feature = layer.feature(i);
      if (SIGNPOSTS.has(feature.properties.subclass)) continue;
      const named = namesOf(feature.properties);
      const point = named && pointInside(feature);
      if (!point) continue;
      const coordinates = toLngLat(tile, layer.extent, point);
      found.push({
        id: osmId(feature) ?? `coordinate:${coordinateId(coordinates)}`,
        type,
        rawCategory: category(feature.properties),
        coordinates,
        ...named,
      });
    }
  }

  const streets = layers[STREET_LAYER];
  const seen = new Set<string>();
  for (let i = 0; streets && i < streets.length; i++) {
    const feature = streets.feature(i);
    const named = namesOf(feature.properties);
    if (!named) continue;
    let name: string | undefined;
    for (const key in named.names) {
      name = named.names[key];
      break;
    }
    if (!name || seen.has(name)) continue;
    const point = pointInside(feature);
    if (!point) continue;
    seen.add(name);
    const coordinates = toLngLat(tile, streets.extent, point);
    found.push({
      id: `coordinate:${coordinateId(coordinates)}`,
      type: "street",
      rawCategory: `highway/${feature.properties.class}`,
      coordinates,
      ...named,
    });
  }
  return found;
}

/** The places of one tile whose kind is `wanted`, also those without a name. */
export function readTilePois(
  bytes: Uint8Array,
  tile: TileAddress,
  wanted: (kind: TileKind) => boolean,
): TilePoi[] {
  const { poi } = new VectorTile(new PbfReader(bytes)).layers;
  const found: TilePoi[] = [];
  for (let i = 0; poi && i < poi.length; i++) {
    const feature = poi.feature(i);
    const kind = {
      class: `${feature.properties.class}`,
      subclass: `${feature.properties.subclass}`,
    };
    const point = wanted(kind) && pointInside(feature);
    if (!point) continue;
    const coordinates = toLngLat(tile, poi.extent, point);
    found.push({
      id: osmId(feature) ?? `coordinate:${coordinateId(coordinates)}`,
      kind,
      coordinates,
      names: namesOf(feature.properties)?.names ?? {},
    });
  }
  return found;
}

function distanceToLines([px, py]: Point, lines: readonly Point[][]): number {
  let best = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    let start: Point | undefined;
    for (const end of line) {
      const [ax, ay] = start ?? end;
      const dx = end[0] - ax;
      const dy = end[1] - ay;
      const squared = dx * dx + dy * dy;
      const along =
        squared && Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / squared));
      best = Math.min(best, Math.hypot(px - ax - along * dx, py - ay - along * dy));
      start = end;
    }
  }
  return best;
}

/** `12a` for "12 A", so spelling variants of a house number compare equal. */
export function houseKey(raw: string): string {
  return raw.toLowerCase().replace(/\s+/gu, "").replace(/–/gu, "-");
}

/**
 * Whether a tagged house number, which may list or span several, includes
 * `number`. "12-14" spans both, but "41-12" and "12/3" are one number each.
 */
function includesNumber(tagged: unknown, number: string): boolean {
  if (typeof tagged !== "string" && typeof tagged !== "number") return false;
  const text = `${tagged}`;
  // An en dash can spell a range or join the first and last numbers of a list.
  if (text.includes("–") && text.split(/[;,]/u).some((entry) => houseKey(entry) === number))
    return true;
  return text.split(/[;,–]/u).some((part) => {
    const key = houseKey(part);
    if (key === number) return true;
    const [from = "", to, more] = key.split("-");
    if (to === undefined) return false;
    const spans = more === undefined && !(Number.parseInt(from, 10) > Number.parseInt(to, 10));
    return spans && (from === number || to === number);
  });
}

/**
 * The house of a street with this number, in the form of {@link houseKey}. A
 * tile's house numbers do not name their street, so the closest named street
 * decides.
 */
export function findTileHouse(
  bytes: Uint8Array,
  tile: TileAddress,
  street: string,
  number: string,
): TileHouse | undefined {
  const { layers } = new VectorTile(new PbfReader(bytes));
  const houses = layers[HOUSE_LAYER];
  const named = layers[STREET_LAYER];
  if (!houses || !named) return undefined;

  const candidates: { id: string | undefined; point: Point }[] = [];
  for (let i = 0; i < houses.length; i++) {
    const feature = houses.feature(i);
    if (!includesNumber(feature.properties.housenumber, number)) continue;
    // Houses that share a number are merged into one feature, under one of their ids.
    const points = linesOf(feature).flat();
    const id = points.length === 1 ? osmId(feature) : undefined;
    candidates.push(...points.map((point) => ({ id, point })));
  }
  if (candidates.length === 0) return undefined;

  const own: Point[][] = [];
  const others: Point[][] = [];
  for (let i = 0; i < named.length; i++) {
    const feature = named.feature(i);
    const name =
      feature.properties.name || Object.values(namesOf(feature.properties)?.names ?? {})[0];
    (name === street ? own : others).push(...linesOf(feature));
  }

  let best: TileHouse | undefined;
  // How much farther this street is than the closest other one; the least ambiguous house wins.
  let bestShare = CORNER_TOLERANCE;
  // A vector tile gives each layer its own grid. Work in the streets' units.
  const scale = named.extent / houses.extent;
  for (const {
    id,
    point: [x, y],
  } of candidates) {
    const point: Point = [x * scale, y * scale];
    const coordinates = toLngLat(tile, named.extent, point);
    const unitMetres =
      (EQUATOR_M * Math.cos((coordinates[1] * Math.PI) / 180)) / 2 ** tile.z / named.extent;
    const reach = MAX_HOUSE_DISTANCE_M / unitMetres;
    const distance = distanceToLines(point, own);
    if (distance > reach) continue;
    const other = Math.min(distanceToLines(point, others), reach);
    // At a crossing both distances can be zero. Treat it as a tie, like any
    // other equal distance, so it cannot override a less ambiguous house.
    const share = distance === other ? 1 : distance / other;
    if (share >= bestShare) continue;
    best = { id: id ?? `coordinate:${coordinateId(coordinates)}`, coordinates };
    bestShare = share;
  }
  return best;
}
