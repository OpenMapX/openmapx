import { type PlaceIds, persistablePlaceId, type SearchResult } from "@openmapx/core";
import type { SavedPlaceFieldContributors } from "@openmapx/core/saved-place-contributors";
import { savedPlaceAliases } from "@openmapx/core/saved-place-export";

export const SAVED_IMPORT_ACCEPT = ".zip,.csv,.json,.geojson,.gpx,.kml,.kmz";

export type ImportStatus = "exact" | "approximate" | "needsLookup" | "located" | "unresolved";
export interface ImportPlace {
  name: string;
  /** The durable place the row stands for, from an OpenMapX export or a located lookup. */
  placeId?: string;
  ids?: PlaceIds;
  address?: string;
  note?: string;
  lat?: number;
  lng?: number;
  status: ImportStatus;
  geocoder?: SearchResult;
  fieldContributors?: SavedPlaceFieldContributors;
}
export interface ImportList {
  name: string;
  source: string;
  systemList?: "$favorites" | "$wantToGo" | "$starredPlaces";
  places: ImportPlace[];
  /** Rows of a table left out because they name no usable location. */
  skippedRows?: number;
}
export type ImportErrorCode =
  | "unsupported"
  | "malformed"
  | "empty"
  | "noCoordinates"
  | "emptyTracks"
  | "takeoutNoSaved"
  | "networkLink"
  | "tooLarge";
export interface ParsedImport {
  lists: ImportList[];
  skippedLists: string[];
  errors: { file: string; code: ImportErrorCode }[];
}
export interface ParseOptions {
  droppedPin?: string;
  tagsLabel?: string;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
}
export class ImportFileError extends Error {
  constructor(readonly code: ImportErrorCode) {
    super(code);
  }
}
export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
export function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
export function truncate(value: string, limit: number): string {
  const result = value.slice(0, limit);
  return /[\uD800-\uDBFF]$/.test(result) ? result.slice(0, -1) : result;
}
export function validCoordinates(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180 &&
    (lat !== 0 || lng !== 0)
  );
}
export function makePlace(input: Omit<ImportPlace, "ids"> & { ids?: unknown }): ImportPlace {
  const { placeId, ids, ...rest } = input;
  const durable = persistablePlaceId(placeId);
  const aliases = input.status === "exact" ? savedPlaceAliases(placeId, ids) : undefined;
  return {
    ...rest,
    ...(durable ? { placeId: durable } : {}),
    ...(aliases ? { ids: aliases } : {}),
    name: truncate(input.name.trim(), 500),
    address: input.address ? truncate(input.address, 500) : undefined,
    note: input.note ? truncate(input.note, 2000) : undefined,
  };
}
/** The lists Google Maps starts with, by their names in English and German. */
const GOOGLE_LISTS = new Map<string, ImportList["systemList"]>([
  ["want to go", "$wantToGo"],
  ["wunschziele", "$wantToGo"],
  ["möchte ich hin", "$wantToGo"],
  ["favourite places", "$favorites"],
  ["favorite places", "$favorites"],
  ["favoriten", "$favorites"],
  ["starred places", "$starredPlaces"],
  ["saved places", "$starredPlaces"],
  ["markierte orte", "$starredPlaces"],
  ["gespeicherte orte", "$starredPlaces"],
]);
export function fileList(name: string, places: ImportPlace[], source: string): ImportList {
  const base = (
    name
      .split("/")
      .pop()
      ?.replace(/\.[^.]+$/, "") || name
  ).normalize("NFC");
  const systemList = GOOGLE_LISTS.get(base.toLowerCase());
  return { name: truncate(base, 200), places, source, systemList };
}
