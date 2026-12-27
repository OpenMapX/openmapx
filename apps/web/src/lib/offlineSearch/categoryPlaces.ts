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
import { type OfflineNameIndex, tilesOf } from "./nameIndex";
import { readTilePois, type TileKind } from "./tileNames";

/** How far around the middle of the visible map places are looked for. */
const REACH_M = 8_000;
/** The platforms and directions of a stop share its name. */
const SAME_STOP_M = 300;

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
  let clipped = false;
  const wanted = (await index.areas()).flatMap((area) => {
    // Across 180 degrees the view goes on where the longitudes of the areas start again.
    const parts = [0, 360, -360].flatMap((degrees) => {
      const visible = intersection(view, shifted(area.bbox, degrees));
      if (!visible) return [];
      clipped ||= !cornersOf(visible).every(isNear);
      const searched = intersection(visible, around);
      return searched && isNear(closestTo(middle, searched)) ? [shifted(searched, -degrees)] : [];
    });
    return parts.length ? [{ ...area, parts }] : [];
  });
  const readers = new Map<string, Awaited<ReturnType<typeof index.tileReader>>>();
  for (const { packageId } of wanted) {
    signal?.throwIfAborted();
    await index.tileReader(packageId).then(
      (reader) => readers.set(packageId, reader),
      () => {},
    );
  }
  const readable = [...readers.keys()];
  let failed = wanted.length - readable.length;
  for (const { packageId, parts, contributors, nameZoom } of wanted) {
    const reader = readers.get(packageId);
    if (!reader) continue;
    try {
      for (const tile of parts.flatMap((part) => tilesOf(part, nameZoom))) {
        const bytes = await reader.tile(tile.z, tile.x, tile.y);
        signal?.throwIfAborted();
        if (!bytes) continue;
        for (const { id, kind, coordinates, names } of readTilePois(bytes, tile, isWanted)) {
          if (places.has(id) || !isNear(coordinates)) continue;
          if (!parts.some((part) => isInside(coordinates, part))) continue;
          // Where areas overlap, the others can have an older state of the place.
          if (index.areaShownAt(coordinates, readable) !== packageId) continue;
          const label = kindLabel(kind);
          const own =
            resolveLabelName(names, locale) ??
            names[LOCAL_SCRIPT_NAME_KEY] ??
            Object.values(names)[0];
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
    } catch {
      signal?.throwIfAborted();
      failed++;
    }
  }
  const { results, total, truncated } = rankPoiResults([...places.values()], view);
  return {
    places: results,
    total: clipped || failed ? undefined : total,
    truncated,
    clipped,
    areas: !wanted.length
      ? "none"
      : !failed
        ? "all"
        : failed < wanted.length || places.size
          ? "some"
          : "unreadable",
  };
}
