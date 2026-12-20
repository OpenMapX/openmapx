"use client";

import {
  type BoundingBox,
  coordinateId,
  isPersistablePlaceId,
  type LngLat,
  PANEL,
  readJourneyParams,
} from "@openmapx/core";
import {
  formatLngLat,
  formatNumber,
  MAX_MAP_QUERY_LENGTH,
  type MapLinkParam,
  MAP_LINK_PARAMS as P,
  parseFinite,
  parseLinkBoolean,
  parseLngLatParam,
  splitCsv,
  validLngLat,
} from "@openmapx/core/map-link-params";

export {
  formatLabeledPoint,
  formatScheduleParam,
  formatWaypointParams,
  parseLabeledPoint,
  parseScheduleParam,
  writeJourneyParams,
} from "@openmapx/core";
export {
  formatLngLat,
  parseLngLatParam,
  setCsvParam,
  splitCsv,
} from "@openmapx/core/map-link-params";

/** An external request to read the URL; UPDATE writes the current stores to it. */
export const DEEPLINK_OPEN_EVENT = "openmapx:deeplink:open";
export const DEEPLINK_UPDATE_EVENT = "openmapx:deeplink:update";

/** The overlay parameters, each passed through as its raw string. */
const OVERLAY_SETTING_PARAMS = [
  P.weather,
  P.satelliteLayer,
  P.satelliteDate,
  P.satelliteOpacity,
  P.earthquakes,
  P.wildfires,
  P.naturalEventDays,
  P.naturalEventCategories,
  P.weatherAlertSeverities,
  P.environmentSensor,
  P.streetLevelImage,
  P.hikingTrail,
  P.winterSportsFeature,
  P.cyclingAutomatic,
  P.liveTransitExcludedProviders,
  P.liveTransitExcludedModes,
  P.liveTransitExcludedCodespaces,
  P.liveTransitVehicle,
] as const;

type OverlaySettingParam = (typeof OVERLAY_SETTING_PARAMS)[number];

export const DEEPLINK_PARAMS: ReadonlySet<MapLinkParam> = new Set(Object.values(P));

export interface CameraDeepLink {
  center: LngLat;
  zoom: number;
  bearing?: number;
  pitch?: number;
}

export interface DeepLinkPlace {
  savedReference?: boolean;
  id: string;
  coords: LngLat;
  name: string;
  category?: string;
  rawCategory?: string;
  /** Name of the transit stop the place was opened for (see `Place.transitStop`). */
  stopName?: string;
}

export interface ParsedDeepLink {
  hasDeepLinkParams: boolean;
  map?: CameraDeepLink;
  baseLayer?: string;
  globe?: boolean;
  buildingsOff?: boolean;
  overlays?: string[];
  panel?: string;
  place?: DeepLinkPlace;
  directions?: ReturnType<typeof readJourneyParams>;
  category?: {
    id: string;
    bbox?: BoundingBox;
  };
  /** A free-text search of an area (the results list a typed query opens). */
  textSearch?: {
    text: string;
    bbox?: BoundingBox;
  };
  dataSource?: {
    id: string;
    itemId?: string;
    bbox?: BoundingBox;
  };
  saved?: {
    tab?: string;
    listId?: string;
  };
  measurement?: {
    mode: string;
    unitSystem?: string;
    points: LngLat[];
    finalized: boolean;
  };
  travelTime?: {
    mode: string;
    origin?: LngLat;
    minutes: number[];
  };
  /** Every overlay parameter, empty when the link does not carry it. */
  overlaySettings: Record<OverlaySettingParam, string>;
}

export type ShareCurrentUrlResult = "shared" | "copied" | "cancelled" | "unavailable";

export function formatCameraParam(camera: CameraDeepLink): string {
  const parts = [
    formatLngLat(camera.center),
    formatNumber(camera.zoom, 2),
    formatNumber(camera.bearing ?? 0, 1),
    formatNumber(camera.pitch ?? 0, 1),
  ];
  return parts.join(",");
}

export interface LocationShareTarget {
  savedReference?: boolean;
  id: string;
  coordinates: LngLat;
  name: string;
  category?: string;
  rawCategory?: string;
}

export function buildLocationShareUrl(currentHref: string, target: LocationShareTarget): string {
  const url = new URL(currentHref);
  url.search = "";
  url.hash = "";
  url.searchParams.set(
    P.camera,
    formatCameraParam({ center: target.coordinates, zoom: 16, bearing: 0, pitch: 0 }),
  );
  url.searchParams.set(P.panel, PANEL.PLACE);
  writePlaceParams(url.searchParams, target);
  return url.toString();
}

/** The place parameters of a link; the transit stop only when the place has one. */
export function writePlaceParams(
  params: URLSearchParams,
  place: LocationShareTarget & { transitStopName?: string },
): void {
  const tooLong = () => params.toString().length + 1 > MAX_MAP_QUERY_LENGTH;
  params.set(P.place, place.id);
  params.set(P.placeLocation, formatLngLat(place.coordinates));
  if (place.savedReference) params.set(P.savedReference, "1");
  if (place.name) params.set(P.placeName, place.name);
  if (place.category) params.set(P.placeCategory, place.category);
  if (place.rawCategory) params.set(P.placeRawCategory, place.rawCategory);
  if (place.transitStopName) params.set(P.placeTransitStop, place.transitStopName);

  // The phone and web reader count the encoded query, including the leading '?'.
  for (const key of [P.placeRawCategory, P.placeCategory, P.placeTransitStop, P.placeName]) {
    if (!tooLong()) break;
    params.delete(key);
  }
  if (!place.id || (tooLong() && !isPersistablePlaceId(place.id))) {
    params.set(P.place, `coordinate:${coordinateId(place.coordinates)}`);
    params.delete(P.savedReference);
  }
  if (tooLong()) {
    // Prioritize the place over bulky map state, such as a measurement trace.
    const keep = new Set<string>([P.place, P.placeLocation, P.savedReference, P.camera, P.panel]);
    for (const key of new Set(params.keys())) if (!keep.has(key)) params.delete(key);
    if (tooLong()) params.delete(P.camera);
    if (tooLong()) params.set(P.panel, PANEL.PLACE);
  }
}

export function parseCameraParam(value: string | null): CameraDeepLink | null {
  if (!value) return null;
  const parts = value.split(",");
  if (parts.length < 3) return null;
  const coords = parseLngLatParam(`${parts[0]},${parts[1]}`);
  const zoom = parseFinite(parts[2] ?? null);
  if (!coords || zoom === null || zoom < 0 || zoom > 24) return null;
  const bearing = parseFinite(parts[3] ?? null) ?? 0;
  const pitch = parseFinite(parts[4] ?? null) ?? 0;
  return {
    center: coords,
    zoom,
    bearing,
    pitch: Math.max(0, Math.min(85, pitch)),
  };
}

export function formatBboxParam(bbox: BoundingBox): string {
  return [
    formatNumber(bbox.west, 6),
    formatNumber(bbox.south, 6),
    formatNumber(bbox.east, 6),
    formatNumber(bbox.north, 6),
  ].join(",");
}

export function parseBboxParam(value: string | null): BoundingBox | null {
  if (!value) return null;
  const [westRaw, southRaw, eastRaw, northRaw] = value.split(",");
  const west = parseFinite(westRaw ?? null);
  const south = parseFinite(southRaw ?? null);
  const east = parseFinite(eastRaw ?? null);
  const north = parseFinite(northRaw ?? null);
  if (west === null || south === null || east === null || north === null) return null;
  if (!validLngLat(west, south) || !validLngLat(east, north)) return null;
  if (south > north) return null;
  return { west, south, east, north };
}

export function formatLngLatList(points: readonly LngLat[]): string {
  return points.map(formatLngLat).join(";");
}

export function parseLngLatListParam(value: string | null): LngLat[] {
  if (!value) return [];
  return value
    .split(";")
    .map(parseLngLatParam)
    .filter((point): point is LngLat => Boolean(point));
}

export function paramsWithoutDeepLink(search: string | URLSearchParams): URLSearchParams {
  const params = toSearchParams(search);

  for (const key of DEEPLINK_PARAMS) {
    params.delete(key);
  }

  return params;
}

function toSearchParams(search: string | URLSearchParams): URLSearchParams {
  return typeof search === "string"
    ? new URLSearchParams(search.startsWith("?") ? search.slice(1) : search)
    : new URLSearchParams(search.toString());
}

/**
 * The surfaces a deep link has open, outermost first — what the Back gesture
 * steps through, one entry per level. The camera, base layer and overlays are
 * deliberately not part of it: panning the map or toggling a layer is not a
 * place to go back to.
 *
 * Segments are `kind` or `kind:identity`; two paths that differ only in the
 * identity of their last segment are siblings (another place in the same list).
 */
export function navigationPath(search: string | URLSearchParams): string[] {
  const params = toSearchParams(search);
  const panel = params.get(P.panel);
  const categoryId = params.get(P.category);
  const text = params.get(P.search);
  const source = params.get(P.dataSource);
  const path: string[] = [];

  if (categoryId) path.push(`category:${categoryId}`);
  else if (text) path.push(`search:${text}`);
  else if (source) path.push(`datasource:${source}`);
  else if (panel && panel !== PANEL.PLACE && panel !== PANEL.PLACE_CARD) path.push(panel);

  const list = params.get(P.savedList);
  if (panel === PANEL.SAVED && list) path.push(`list:${list}`);
  const item = params.get(P.dataSourceItem);
  if (source && item) path.push(`item:${item}`);
  const place = params.get(P.place);
  if (place && params.has(P.placeLocation)) path.push(`place:${place}`);

  if (params.has(P.measurement)) path.push("tool:measure");
  if (params.has(P.travelTime)) path.push("tool:iso");
  return path;
}

function hasAnyDeepLinkParam(params: URLSearchParams): boolean {
  for (const key of DEEPLINK_PARAMS) {
    if (params.has(key)) return true;
  }
  return false;
}

export function parseDeepLinkSearch(search: string | URLSearchParams): ParsedDeepLink {
  const raw = search.toString();
  const params =
    raw.length + (raw.startsWith("?") ? 0 : 1) > MAX_MAP_QUERY_LENGTH
      ? new URLSearchParams()
      : toSearchParams(raw);

  const placeId = params.get(P.place);
  const placeCoords = parseLngLatParam(params.get(P.placeLocation));

  const place =
    placeId && placeCoords
      ? {
          id: placeId,
          ...(params.get(P.savedReference) === "1" ? { savedReference: true } : {}),
          coords: placeCoords,
          name: params.get(P.placeName) ?? "",
          category: params.get(P.placeCategory) ?? undefined,
          rawCategory: params.get(P.placeRawCategory) ?? undefined,
          stopName: params.get(P.placeTransitStop) ?? undefined,
        }
      : undefined;

  const categoryId = params.get(P.category);
  const searchText = params.get(P.search);
  const sourceId = params.get(P.dataSource);
  const measureMode = params.get(P.measurement);
  const isoMode = params.get(P.travelTime);
  const bounds = parseBboxParam(params.get(P.bounds)) ?? undefined;
  return {
    hasDeepLinkParams: hasAnyDeepLinkParam(params),
    map: parseCameraParam(params.get(P.camera)) ?? undefined,
    baseLayer: params.get(P.baseLayer) ?? undefined,
    globe: parseLinkBoolean(params.get(P.globe)),
    buildingsOff: parseLinkBoolean(params.get(P.buildings)) === false,
    overlays: splitCsv(params.get(P.overlay)),
    panel: params.get(P.panel) ?? undefined,
    place,
    directions: readJourneyParams(params),
    category: categoryId ? { id: categoryId, bbox: bounds } : undefined,
    textSearch: !categoryId && searchText ? { text: searchText, bbox: bounds } : undefined,
    dataSource: sourceId
      ? {
          id: sourceId,
          itemId: params.get(P.dataSourceItem) ?? undefined,
          bbox: bounds,
        }
      : undefined,
    saved:
      params.has(P.savedTab) || params.has(P.savedList) || params.get(P.panel) === PANEL.SAVED
        ? {
            tab: params.get(P.savedTab) ?? undefined,
            listId: params.get(P.savedList) ?? undefined,
          }
        : undefined,
    measurement: measureMode
      ? {
          mode: measureMode,
          unitSystem: params.get(P.measurementUnits) ?? undefined,
          points: parseLngLatListParam(params.get(P.measurementPoints)),
          finalized: parseLinkBoolean(params.get(P.measurementFinished)) === true,
        }
      : undefined,
    travelTime: isoMode
      ? {
          mode: isoMode,
          origin: parseLngLatParam(params.get(P.travelTimeOrigin)) ?? undefined,
          minutes: splitCsv(params.get(P.travelTimeMinutes))
            .map((value) => Number(value))
            .filter((value) => Number.isFinite(value) && value > 0),
        }
      : undefined,
    // An entry for every parameter in the tuple, so the record is complete.
    overlaySettings: Object.fromEntries(
      OVERLAY_SETTING_PARAMS.map((name) => [name, params.get(name) ?? ""]),
    ) as Record<OverlaySettingParam, string>,
  };
}

export function requestDeepLinkUpdate(): string {
  if (typeof window === "undefined") return "";
  window.dispatchEvent(new Event(DEEPLINK_UPDATE_EVENT));
  const url = new URL(window.location.href);
  if (/^#(?:savedRow|sharedPlace)=/.test(url.hash)) url.hash = "";
  return url.href;
}

export async function shareUrl({
  url,
  title = "OpenMapX",
  text,
}: {
  url: string;
  title?: string;
  text?: string;
}): Promise<ShareCurrentUrlResult> {
  if (typeof navigator === "undefined") return "unavailable";
  const payload = { title, text, url };
  if (typeof navigator.share === "function" && (navigator.canShare?.(payload) ?? true)) {
    try {
      await navigator.share(payload);
      return "shared";
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return "cancelled";
    }
  }
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(url);
      return "copied";
    }
  } catch {
    return "unavailable";
  }
  return "unavailable";
}

export async function shareCurrentUrl({
  title = "OpenMapX",
  text,
}: {
  title?: string;
  text?: string;
} = {}): Promise<ShareCurrentUrlResult> {
  if (typeof window === "undefined") return "unavailable";
  return shareUrl({ title, text, url: requestDeepLinkUpdate() });
}
