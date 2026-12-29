import type { ImportPlacesInput } from "@openmapx/core";
import { MAX_SAVED_IMPORT_BYTES, MAX_SAVED_IMPORT_PLACES } from "@openmapx/core/saved-lists";

export function nextImportChunk(
  target: ImportPlacesInput["target"],
  places: ImportPlacesInput["places"],
  offset: number,
) {
  // Match the SDK's JSON body, including UTF-8, escaping and separators. The
  // first target can be a list name and later ones use the created list ID.
  const encoder = new TextEncoder();
  const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength;
  let remaining = MAX_SAVED_IMPORT_BYTES - bytes({ target, places: [] });
  const chunk: ImportPlacesInput["places"] = [];
  for (const place of places.slice(offset, offset + MAX_SAVED_IMPORT_PLACES)) {
    remaining -= bytes(place) + (chunk.length ? 1 : 0);
    if (remaining < 0) break;
    chunk.push(place);
  }
  if (!chunk.length) throw new Error("A place exceeds the import request limit");
  return chunk;
}
