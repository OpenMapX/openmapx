import tzLookup from "@photostructure/tz-lookup";

/**
 * Approximate IANA timezone for a coordinate, or `null` for invalid input.
 * Uses compact offline boundary data from `@photostructure/tz-lookup`;
 * timezone offset rules still come from the platform's Intl data.
 *
 * In a module of its own because that data is about 70 KB: code that only
 * formats times in a known zone must not load it.
 */
export function timeZoneAt(lat: number, lng: number): string | null {
  try {
    return tzLookup(lat, lng);
  } catch {
    return null;
  }
}
