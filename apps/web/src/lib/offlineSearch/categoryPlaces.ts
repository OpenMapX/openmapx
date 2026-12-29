import {
  type BoundingBox,
  bboxAroundPoint,
  CATEGORY_DEFINITIONS,
  CATEGORY_FILTERS,
  type CategoryDefinition,
  type CategoryPlace,
  haversineDistance,
  type LngLat,
  needsName,
  normalizeLongitude,
  poiCategoryIconPath,
  rankPoiResults,
} from "@openmapx/core";
import { LOCAL_SCRIPT_NAME_KEY, resolveLabelName } from "../labelNames";
import { PmtilesDirectoryError } from "../offlineAreas/pmtilesReader";
import { type OfflineNameIndex, tileAt, tilesOf } from "./nameIndex";
import { readTilePois, type TileAddress, type TileKind, type TilePoi } from "./tileNames";

/** How far around the middle of the visible map places are looked for. */
const REACH_M = 8_000;
/** The platforms and directions of a stop share its name. */
const SAME_STOP_M = 300;
/** Bounded tile reads per wave so storage I/O overlaps without unbounded fan-out. */
const TILE_READ_CONCURRENCY = 16;

/** What the categories below are named after, but OpenMapTiles has no places of. */
const NOT_ON_MAPS: ReadonlySet<string> = new Set([
  "aeds",
  "airports",
  "ambulance_stations",
  "beaches",
  "blood_donation",
  "car_rental",
]);

/** Stops by class and subclass, with the text in `transit` that names their mode. */
const STOPS: Readonly<Record<string, string>> = {
  "railway/station": "trains",
  "railway/halt": "trains",
  "railway/subway": "subway",
  "railway/tram_stop": "trams",
  "bus/bus_station": "buses",
  "bus/bus_stop": "buses",
  "ferry_terminal/ferry_terminal": "ferries",
};

/** Categories of the downloaded maps, including two that only data sources answer online. */
export const OFFLINE_CATEGORIES: readonly CategoryDefinition[] = [
  { id: "fuel", label: "Gas Stations" },
  { id: "ev_charging", label: "EV Charging" },
]
  .map(
    (category): CategoryDefinition => ({
      ...category,
      showInChipBar: true,
      iconPath: poiCategoryIconPath(category.id),
    }),
  )
  .concat(CATEGORY_DEFINITIONS.filter(({ id }) => !NOT_ON_MAPS.has(id)));

export const isOfflineCategory = (id: string) => OFFLINE_CATEGORIES.some((each) => each.id === id);

type KindFilter = (typeof CATEGORY_FILTERS)[string][number];

/** Whether a filter for OpenStreetMap tags takes in a kind of the map tiles, which have no other tags. */
function takesIn({ value, tags }: KindFilter, kind: TileKind): boolean {
  if (kind.class === "place_of_worship") return kind.subclass === tags?.religion;
  // An office can share its value with a place, such as `university`.
  return kind.subclass === value && !tags && kind.class !== "office";
}

/** The text in `transit` that names the mode of a stop. */
export const stopLabelKey = (kind: TileKind): string | undefined =>
  STOPS[`${kind.class}/${kind.subclass}`];

export interface CategoryQuery {
  category: string;
  bbox: BoundingBox;
  locale: string;
  /** The name of a kind of place in the app's language. */
  kindLabel: (kind: TileKind) => string;
  signal?: AbortSignal;
}

export interface FoundPlaces {
  places: CategoryPlace[];
  /** How many there are, unless some were not looked for. */
  total?: number;
  /** Whether there are more than `places` has. */
  truncated: boolean;
  /** Whether a downloaded area in the view reaches farther than the search. */
  clipped: boolean;
  /** Which of the downloaded areas around the middle of the map could be read, if there are any. */
  areas: "none" | "unreadable" | "some" | "all";
}

function intersection(a: BoundingBox, b: BoundingBox): BoundingBox | undefined {
  const west = Math.max(a.west, b.west);
  const south = Math.max(a.south, b.south);
  const east = Math.min(a.east, b.east);
  const north = Math.min(a.north, b.north);
  return west < east && south < north ? { west, south, east, north } : undefined;
}

/** The same box a number of degrees farther east. */
const shifted = ({ west, south, east, north }: BoundingBox, degrees: number): BoundingBox => ({
  west: west + degrees,
  south,
  east: east + degrees,
  north,
});

const cornersOf = ({ west, south, east, north }: BoundingBox): LngLat[] => [
  [west, south],
  [east, south],
  [west, north],
  [east, north],
];

const closestTo = ([lng, lat]: LngLat, { west, south, east, north }: BoundingBox): LngLat => [
  Math.min(Math.max(lng, west), east),
  Math.min(Math.max(lat, south), north),
];

const isInside = ([lng, lat]: LngLat, { west, south, east, north }: BoundingBox) =>
  lng >= west && lng <= east && lat >= south && lat <= north;

async function waitForRead<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  let abort = () => {};
  try {
    // The race keeps observing the read even if cancellation wins.
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

const tileKey = ({ x, y }: TileAddress) => `${x}/${y}`;

/** The places of a category that the downloaded maps show in `bbox`, ranked as the server does. */
export async function findCategoryPlaces(
  index: OfflineNameIndex,
  { category, bbox, locale, kindLabel, signal }: CategoryQuery,
): Promise<FoundPlaces> {
  const isTransit = category === "transit";
  const filters = CATEGORY_FILTERS[category] ?? [];
  const isWanted = (kind: TileKind) =>
    isTransit ? stopLabelKey(kind) !== undefined : filters.some((filter) => takesIn(filter, kind));
  // As online, only the kind the category is named after may be listed without a name.
  const [main] = filters;
  const canBeUnnamed = (kind: TileKind) =>
    !isTransit && main !== undefined && !needsName(main) && takesIn(main, kind);

  const places = new Map<string, CategoryPlace>();
  const stops = new Map<string, LngLat[]>();
  const isNewStop = (name: string, position: LngLat) => {
    const known = stops.get(name) ?? [];
    if (known.some((other) => haversineDistance(other, position) < SAME_STOP_M)) return false;
    stops.set(name, [...known, position]);
    return true;
  };
  // The map can show a copy of the world, beyond 180 degrees.
  const lng = (bbox.west + bbox.east) / 2;
  const middle: LngLat = [normalizeLongitude(lng), (bbox.south + bbox.north) / 2];
  const view = shifted(bbox, middle[0] - lng);
  const around = bboxAroundPoint(middle, REACH_M);
  const isNear = (position: LngLat) => haversineDistance(position, middle) <= REACH_M;
  const clippedAreas = new Set<string>();
  const wanted = (await index.areas()).flatMap((area) => {
    // Across 180 degrees the view goes on where the longitudes of the areas start again.
    const parts = [0, 360, -360].flatMap((degrees) => {
      const visible = intersection(view, shifted(area.bbox, degrees));
      if (!visible) return [];
      if (!cornersOf(visible).every(isNear)) clippedAreas.add(area.packageId);
      const searched = intersection(visible, around);
      return searched && isNear(closestTo(middle, searched)) ? [shifted(searched, -degrees)] : [];
    });
    return parts.length ? [{ ...area, parts }] : [];
  });
  // Keep only nearby matches until we know which overlapping tiles were readable.
  const scanned = [];
  for (const { packageId, parts, contributors, nameZoom } of wanted) {
    signal?.throwIfAborted();
    const reader = await index.tileReader(packageId).catch(() => undefined);
    if (!reader) continue;
    const matches: TilePoi[] = [];
    const failed = new Set<string>();
    let readAny = false;
    const tiles = parts.flatMap((part) => tilesOf(part, nameZoom));
    let archiveUnavailable = false;
    for (
      let start = 0;
      start < tiles.length && !archiveUnavailable;
      start += TILE_READ_CONCURRENCY
    ) {
      signal?.throwIfAborted();
      const waveEnd = Math.min(start + TILE_READ_CONCURRENCY, tiles.length);
      // Observe every rejection now, even if an earlier read ends the wave.
      const reads = tiles.slice(start, waveEnd).map(async (tile) => {
        try {
          return { tile, bytes: await reader.tile(tile.z, tile.x, tile.y) };
        } catch (error) {
          return { tile, error };
        }
      });
      const failedDirectories = new Set<PmtilesDirectoryError>();
      for (const [offset, read] of reads.entries()) {
        const result = await waitForRead(read, signal);
        signal?.throwIfAborted();
        const { tile } = result;
        let pois: TilePoi[];
        try {
          let bytes = result.bytes;
          if ("error" in result) {
            // Only later tiles waiting on this same evicted directory get another read.
            const { error } = result;
            if (!(error instanceof PmtilesDirectoryError)) throw error;
            if (!failedDirectories.has(error)) {
              failedDirectories.add(error);
              throw error;
            }
            bytes = await waitForRead(reader.tile(tile.z, tile.x, tile.y), signal);
          }
          signal?.throwIfAborted();
          pois = bytes ? readTilePois(bytes, tile, isWanted) : [];
        } catch {
          signal?.throwIfAborted();
          failed.add(tileKey(tile));
          const readable = await waitForRead(reader.canReadHeader(), signal);
          signal?.throwIfAborted();
          if (!readable) {
            // Unread tiles must also allow fallback to an overlapping download.
            for (let unread = start + offset + 1; unread < tiles.length; unread++) {
              const unreadTile = tiles[unread];
              if (unreadTile) failed.add(tileKey(unreadTile));
            }
            archiveUnavailable = true;
            break;
          }
          continue;
        }
        readAny = true;
        for (const poi of pois) {
          if (isNear(poi.coordinates) && parts.some((part) => isInside(poi.coordinates, part)))
            matches.push(poi);
        }
      }
    }
    if (readAny) scanned.push({ packageId, contributors, nameZoom, failed, matches });
  }

  // A download can disappear in another tab while the tiles are being read.
  const stored = new Set(await index.packageIds());
  signal?.throwIfAborted();
  const clipped = [...clippedAreas].some((id) => stored.has(id));
  const count = wanted.filter(({ packageId }) => stored.has(packageId)).length;
  const available = scanned.filter(({ packageId }) => stored.has(packageId));
  const readable = available.map(({ packageId }) => packageId);
  const damaged = available.some(({ failed }) => failed.size);
  // Only a failed tile permits a fallback. An empty tile can mean a place closed.
  const readableAt = (coordinates: LngLat) => {
    if (!damaged) return readable;
    return available
      .filter(
        ({ failed, nameZoom }) =>
          !failed.size || !failed.has(tileKey(tileAt(coordinates, nameZoom))),
      )
      .map(({ packageId }) => packageId);
  };
  for (const { packageId, contributors, matches } of available) {
    for (const { id, kind, coordinates, names } of matches) {
      if (places.has(id)) continue;
      if (index.areaShownAt(coordinates, readableAt(coordinates)) !== packageId) continue;
      const label = kindLabel(kind);
      const own =
        resolveLabelName(names, locale) ?? names[LOCAL_SCRIPT_NAME_KEY] ?? Object.values(names)[0];
      const name = own ?? (canBeUnnamed(kind) ? label : undefined);
      if (!name || (isTransit && !isNewStop(`${label}/${name}`, coordinates))) continue;
      places.set(id, {
        id,
        name,
        coordinates,
        category: kind.class === "place_of_worship" ? kind.class : kind.subclass,
        categoryLabel: label,
        contributors,
      });
    }
  }
  const complete = !damaged && available.length === count;
  const { results, total, truncated } = rankPoiResults([...places.values()], view);
  return {
    places: results,
    total: clipped || !complete ? undefined : total,
    truncated,
    clipped,
    areas: !count ? "none" : complete ? "all" : available.length ? "some" : "unreadable",
  };
}
