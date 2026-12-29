/** Saved places one account may hold across all of its lists. */
export const MAX_SAVED_PLACES_PER_USER = 50_000;
/** Saved lists one account may hold, including the system lists. */
export const MAX_SAVED_LISTS_PER_USER = 500;
/** Both limits apply to one JSON request when importing saved places. */
export const MAX_SAVED_IMPORT_BYTES = 8 * 1024 * 1024;
export const MAX_SAVED_IMPORT_PLACES = 2000;
/** One saved list download or import file, including its expanded contents. */
export const MAX_SAVED_FILE_BYTES = 200 * 1024 * 1024;
/** Bound complete list reads separately from small metadata and individual import requests. */
export const MAX_SAVED_LIST_JSON_BYTES = 128 * 1024 * 1024;
/** Characters in the name of a saved list or trip. */
export const MAX_SAVED_NAME_LENGTH = 200;

/** Only these persisted names identify protected, translated system lists. */
export function isSystemSavedList(name: string): boolean {
  return name === "$favorites" || name === "$wantToGo" || name === "$starredPlaces";
}
