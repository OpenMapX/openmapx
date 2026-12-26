import type {
  AutocompleteResult,
  BBox,
  BrandSummary,
  CategoryId,
  LabeledPlace,
  LngLat,
  Place,
  PlaceSelection,
  SavedPlace,
  SearchResult,
} from "@openmapx/core";
import {
  API_ENDPOINTS,
  apiClient,
  areaRadius,
  bboxAroundPoint,
  createPlace,
  idsFromPrimaryOrCoords,
  isTransitRawCategory,
  resolveStopAsPlace,
  waypointPlace,
} from "@openmapx/core";
import type { ContributingRecord, FieldContributors } from "@openmapx/mobility-core/contributors";
import {
  captureFieldContributors,
  contributorsForRecords,
} from "@openmapx/mobility-core/contributors";
import type { TransitStop } from "@openmapx/mobility-core/transit";
import type { SearchArea } from "@/lib/launchExplore";
import { savedPlaceName, savedPlaceToPlace } from "@/lib/openSavedPlace";
import type { PickedStop } from "@/stores/stopSearchStore";
import { type CategoryAnswerRow, searchArea } from "./categoryAnswer";
import { savedRecord } from "./localSuggestions";

/** A selection's record in the search history: the text and the destination it named. */
export interface SearchHistoryEntry {
  search: string;
  destination: { id: string; label: string; coordinates?: LngLat };
}

/** What a selection opens once the search closes. */
export type SearchTarget =
  | {
      kind: "place";
      place: PlaceSelection;
      /** Where the map goes, unless the place has a `boundingBox` to show instead. */
      flyTo?: LngLat;
      /** A transit place whose stop is looked up near it, under this name. */
      transitLookup?: { coordinates: LngLat; name: string };
    }
  | { kind: "stop"; stop: TransitStop; flyTo?: LngLat }
  | { kind: "brand"; brand: BrandSummary }
  /** `area` is where to search, when it is not the area on the map. */
  | { kind: "category"; categoryId: CategoryId; area?: SearchArea }
  | { kind: "data-source"; sourceId: string; area?: SearchArea }
  | { kind: "none" };

export type SearchAction =
  /** Phone directions borrowed the search to choose a stop. */
  | ({ kind: "pick-stop" } & PickedStop)
  /** A past search runs again, as if typed and submitted. */
  | { kind: "run-recent"; text: string }
  /** The plain search of the visible area for the typed text. */
  | { kind: "search-area"; text: string }
  | {
      kind: "select";
      /** The text the box keeps, or null to leave it and let the blur close the list. */
      query: string | null;
      history?: SearchHistoryEntry;
      target: SearchTarget;
    }
  | { kind: "none" };

export interface SearchActionContext {
  /** The typed text, trimmed. */
  query: string;
  /** Whether phone directions borrowed the search to choose a stop. */
  stopSearch: boolean;
  /** Whether the selection enters the search history; Enter already recorded the typed text. */
  recordHistory: boolean;
  /** Category ids an integration's data source answers instead of the POI search. */
  dataSourceCategoryIds: readonly string[];
}

/** Carry displayed search fields into the selected place without blending hidden ranking metadata. */
function searchSelectionContributors(
  result: ContributingRecord & {
    fieldContributors?: FieldContributors;
    ids?: Record<string, string | undefined>;
  },
  nameField = "label",
  addressField = "label",
) {
  const fieldContributors = Object.fromEntries(
    Object.entries({
      name: nameField,
      address: addressField,
      addressEvidence: "addressEvidence",
      directOsmReference: "directOsmReference",
      coordinates: "coordinates",
      boundingBox: "boundingBox",
      category: "type",
      rawCategory: "rawCategory",
    }).flatMap(([target, source]) =>
      Object.entries(captureFieldContributors(result, source, target)),
    ),
  );
  for (const scheme of Object.keys(result.ids ?? {}))
    Object.assign(fieldContributors, captureFieldContributors(result, `ids.${scheme}`));
  // Primary identity is retained even when the suggestion has no secondary IDs.
  Object.assign(fieldContributors, captureFieldContributors(result, "id", "ids"));
  return {
    fieldContributors,
    contributors: contributorsForRecords(
      Object.values(fieldContributors).map((contributors) => ({ contributors })),
    ),
  };
}

/** Whether nothing can look up the outline of a result, because only its position is known. */
const hasNoOutline = ({ id }: Pick<AutocompleteResult, "id">) => id.startsWith("coordinate:");

/**
 * The area to show for a result, always with the result itself in it. A village
 * mapped as a point is shown with its usual size. A country is not, since
 * islands far away stretch its extent.
 */
function extentOf(
  row: Pick<AutocompleteResult, "id" | "type" | "rawCategory" | "boundingBox">,
  coordinates: LngLat,
): BBox | undefined {
  if (row.type === "region" && row.rawCategory?.endsWith("country")) return undefined;
  if (row.boundingBox) {
    // The extent can come from another provider's record of the place than its position.
    const [lng, lat] = coordinates;
    const [west, south, east, north] = row.boundingBox;
    return [Math.min(west, lng), Math.min(south, lat), Math.max(east, lng), Math.max(north, lat)];
  }
  const isPoint = row.id.startsWith("osm:node/") || hasNoOutline(row);
  const radius = isPoint ? areaRadius(row) : undefined;
  if (radius === undefined) return undefined;
  const { west, south, east, north } = bboxAroundPoint(coordinates, radius);
  return [west, south, east, north];
}

/**
 * An area of unknown extent is framed by its outline, once the details bring it;
 * a fixed-zoom flight first would jump in and out.
 */
function flightTo(
  row: Pick<AutocompleteResult, "id" | "type">,
  coordinates: LngLat,
): LngLat | undefined {
  return row.type === "region" && !hasNoOutline(row) ? undefined : coordinates;
}

/** The action a chosen suggestion row starts. */
export function resolveSearchAction(
  row: CategoryAnswerRow & { [savedRecord]?: SavedPlace | LabeledPlace },
  context: SearchActionContext,
): SearchAction {
  if (row.type === "recent_search" && !row.coordinates)
    return { kind: "run-recent", text: row.label };
  const destinationName = row[savedRecord] ? savedPlaceName(row[savedRecord]) : row.label;
  if (context.stopSearch) {
    return row.coordinates
      ? {
          kind: "pick-stop",
          coordinates: row.coordinates,
          label: destinationName,
          place: waypointPlace(row),
        }
      : { kind: "none" };
  }
  if (row.type === "text_search") return { kind: "search-area", text: context.query };

  const history: SearchHistoryEntry | undefined = context.recordHistory
    ? {
        search: row.label,
        destination: {
          id: row.placeId ?? row.id,
          label: destinationName.slice(0, 160),
          coordinates: row.coordinates,
        },
      }
    : undefined;
  const select = (target: SearchTarget): SearchAction => ({
    kind: "select",
    query: row.label,
    ...(history ? { history } : {}),
    target,
  });

  if (row[savedRecord]) {
    return select({
      kind: "place",
      flyTo: row.coordinates,
      place: savedPlaceToPlace(row[savedRecord]),
    });
  }
  if (row.type === "recent_search" && row.coordinates) {
    return select({
      kind: "place",
      flyTo: row.coordinates,
      place: createPlace({
        ...idsFromPrimaryOrCoords(row.id, row.coordinates),
        name: row.label,
        address: "",
        coordinates: row.coordinates,
      }),
    });
  }
  if (row.type === "labeled_place" && row.coordinates) {
    const identity = idsFromPrimaryOrCoords(row.placeId ?? row.id, row.coordinates);
    return select({
      kind: "place",
      flyTo: row.coordinates,
      place: {
        savedReference: true,
        savedRow: `label:${row.id.replace(/^labeled-/, "")}`,
        ...createPlace({
          ...identity,
          ids: { ...row.ids, ...identity.ids },
          ...(row.fieldContributors
            ? { fieldContributors: row.fieldContributors, contributors: row.contributors }
            : searchSelectionContributors(
                row,
                row.sublabel ? "sublabel" : "label",
                row.sublabel ? "sublabel" : "label",
              )),
          name: row.sublabel?.split(" — ")[0] || row.label,
          address: row.sublabel?.split(" — ")[1] ?? row.sublabel ?? row.label,
          coordinates: row.coordinates,
        }),
      },
    });
  }
  if (row.type === "transit_stop" && row.transitStop) {
    return select({ kind: "stop", stop: row.transitStop, flyTo: row.coordinates });
  }
  if (row.type === "brand" && row.brand) return select({ kind: "brand", brand: row.brand });
  if (row.type === "category") {
    // The row id carries the category: "category-restaurants" → "restaurants".
    const categoryId = row.id.replace("category-", "");
    const area = row[searchArea] ? { area: row[searchArea] } : {};
    return select(
      context.dataSourceCategoryIds.includes(categoryId)
        ? { kind: "data-source", sourceId: categoryId, ...area }
        : { kind: "category", categoryId: categoryId as CategoryId, ...area },
    );
  }
  if (!row.coordinates) return select({ kind: "none" });

  const coordinates = row.coordinates;
  return select({
    kind: "place",
    flyTo: flightTo(row, coordinates),
    place: createPlace({
      ...idsFromPrimaryOrCoords(row.id, coordinates),
      ids: { ...row.ids, ...idsFromPrimaryOrCoords(row.id, coordinates).ids },
      ...searchSelectionContributors(
        row,
        "label",
        row.address !== undefined ? "address" : row.sublabel ? "sublabel" : "label",
      ),
      name: row.label,
      address: row.address ?? row.sublabel ?? row.label,
      addressEvidence: row.addressEvidence,
      directOsmReference: row.directOsmReference,
      coordinates,
      boundingBox: extentOf(row, coordinates),
      category: row.type,
      rawCategory: row.rawCategory,
    }),
    // Only a geocoder's own transit classification looks a stop up, never a word in the label.
    ...(row.rawCategory && isTransitRawCategory(row.rawCategory)
      ? { transitLookup: { coordinates, name: row.label } }
      : {}),
  });
}

/** The action Enter starts when the geocoder's first result is a confident match. */
export function resolveGeocodeAction(
  result: SearchResult,
  address: string | undefined,
  isTransit: boolean,
): SearchAction {
  const place = createPlace({
    ...idsFromPrimaryOrCoords(result.id, result.coordinates),
    ids: { ...result.ids, ...idsFromPrimaryOrCoords(result.id, result.coordinates).ids },
    ...searchSelectionContributors(result, "label", result.address ? "address" : "label"),
    name: address ?? result.name ?? result.label,
    address: result.address ?? result.label,
    addressEvidence: result.addressEvidence,
    directOsmReference: result.directOsmReference,
    coordinates: result.coordinates,
    boundingBox: extentOf(result, result.coordinates),
    category: result.type,
    rawCategory: result.rawCategory,
  });
  return {
    kind: "select",
    query: null,
    target: {
      kind: "place",
      place,
      flyTo: flightTo(result, result.coordinates),
      ...(isTransit
        ? { transitLookup: { coordinates: result.coordinates, name: result.name ?? result.label } }
        : {}),
    },
  };
}

/** The action a saved Home, Work or custom place from the empty search starts. */
export function resolveLabeledPlaceAction(place: LabeledPlace, stopSearch: boolean): SearchAction {
  const coordinates: LngLat = [place.lng, place.lat];
  if (stopSearch)
    return {
      kind: "pick-stop",
      coordinates,
      label: savedPlaceName(place),
      place: waypointPlace(savedPlaceToPlace(place)),
    };
  return {
    kind: "select",
    query: place.label,
    target: {
      kind: "place",
      flyTo: coordinates,
      place: savedPlaceToPlace(place),
    },
  };
}

/** Within about 500 m of a transit place, the stop whose name carries every word of `name`. */
export async function findTransitStopPlace(
  coordinates: LngLat,
  name: string,
  isCurrent: () => boolean,
): Promise<Place | null> {
  try {
    const delta = 0.005;
    const stops = await apiClient.get<TransitStop[]>(API_ENDPOINTS.transitStops, {
      sw_lat: String(coordinates[1] - delta),
      sw_lng: String(coordinates[0] - delta),
      ne_lat: String(coordinates[1] + delta),
      ne_lng: String(coordinates[0] + delta),
    });
    if (!isCurrent()) return null;
    // Every word of the name must be a word of the stop's name, then the
    // closest wins. A looser prefix match sent "Frankfurt Airport" to any stop
    // starting "Frankfurt ".
    const words = name.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? ([] as string[]);
    const distance = (stop: TransitStop) =>
      (stop.lng - coordinates[0]) ** 2 + (stop.lat - coordinates[1]) ** 2;
    const match = words.length
      ? stops
          .filter((stop) => {
            const stopWords = stop.name.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? ([] as string[]);
            return words.every((word) => stopWords.includes(word));
          })
          .sort((a, b) => distance(a) - distance(b))[0]
      : undefined;
    if (match) return await resolveStopAsPlace(match);
  } catch {
    // The place panel opens without a stop.
  }
  return null;
}
