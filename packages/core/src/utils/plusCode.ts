import type { LngLat } from "../types/geometry";

// Open Location Code (Plus Codes): open standard by Google, no API key required.
// Spec: https://github.com/google/open-location-code/blob/main/docs/specification.md

const ALPHABET = "23456789CFGHJMPQRVWX";
const CELLS_PER_DEGREE = 8_000;
const FULL_CODE = new RegExp(`^[${ALPHABET}]{8}\\+[${ALPHABET}]{2,}$`);
const SHORT_CODE = `(?:[${ALPHABET}]{2}){2,3}\\+[${ALPHABET}]{2,}`;
const SHORT_WITH_CITY = new RegExp(`^(${SHORT_CODE})[,\\s]+(.+)$`, "i");
const SHORT_ONLY = new RegExp(`^${SHORT_CODE}$`);

function cellIndex(degrees: number): number {
  // Compare in degrees so rounding in the multiplication cannot move an
  // exact boundary into the preceding cell.
  const nearest = Math.round(degrees * CELLS_PER_DEGREE);
  return nearest / CELLS_PER_DEGREE > degrees ? nearest - 1 : nearest;
}

/**
 * Computes an Open Location Code (Plus Code) from a [longitude, latitude] pair.
 * Returns a standard 10-character full code, e.g. "8FVC9G8F+6X".
 */
export function computePlusCode([lng, lat]: LngLat): string {
  const pole = 90 * CELLS_PER_DEGREE;
  const world = 360 * CELLS_PER_DEGREE;
  let row = Math.max(0, Math.min(2 * pole - 1, cellIndex(lat) + pole));
  let column = (((cellIndex(lng) + world / 2) % world) + world) % world;

  let code = "";
  for (let i = 0; i < 5; i++) {
    code = ALPHABET.charAt(row % 20) + ALPHABET.charAt(column % 20) + code;
    row = Math.floor(row / 20);
    column = Math.floor(column / 20);
  }
  return `${code.slice(0, 8)}+${code.slice(8)}`;
}

/**
 * Returns the short form of a Plus Code by dropping the 4-character area prefix.
 */
export function shortenPlusCode(fullCode: string): string {
  return fullCode.slice(4);
}

/** Returns the Plus Codes map URL for a given code. */
export function plusCodeUrl(code: string): string {
  return `https://plus.codes/${code}`;
}

/** Centre of a full Plus Code with at least ten digits, or null for an invalid location. */
export function decodePlusCode(code: string): LngLat | null {
  const normalized = code.replace(/\s/g, "").toUpperCase();
  if (!FULL_CODE.test(normalized)) return null;

  const digits = normalized.replace("+", "");
  let row = 0;
  let column = 0;
  for (let i = 0; i < 10; i += 2) {
    row = row * 20 + ALPHABET.indexOf(digits.charAt(i));
    column = column * 20 + ALPHABET.indexOf(digits.charAt(i + 1));
  }
  if (row >= 180 * CELLS_PER_DEGREE || column >= 360 * CELLS_PER_DEGREE) return null;

  // Up to five more digits each divide the cell into five rows and four columns.
  let rows = CELLS_PER_DEGREE;
  let columns = CELLS_PER_DEGREE;
  for (const ch of digits.slice(10, 15)) {
    const index = ALPHABET.indexOf(ch);
    row = row * 5 + Math.floor(index / 4);
    column = column * 4 + (index % 4);
    rows *= 5;
    columns *= 4;
  }
  return [(column + 0.5) / columns - 180, (row + 0.5) / rows - 90];
}

/** Wraps a longitude into [-180, 180). */
function normalizeLongitude(lng: number): number {
  return ((((lng + 180) % 360) + 360) % 360) - 180;
}

/**
 * Expands a short Plus Code to the full code nearest the reference location,
 * following the Open Location Code "recover nearest" rule: prepend the
 * reference's prefix, then move one cell towards the reference when the result
 * is more than half a cell away in latitude or longitude.
 */
function recoverShortPlusCode(shortCode: string, refLat: number, refLng: number): string | null {
  const c = shortCode.replace(/\s/g, "").toUpperCase();
  const plusIdx = c.indexOf("+");
  if (plusIdx < 0) return null;

  const shortPrefix = c.slice(0, plusIdx);
  if (shortPrefix.length !== 4 && shortPrefix.length !== 6) return null;
  const suffix = c.slice(plusIdx + 1);

  const lat = Math.max(-90, Math.min(90, refLat));
  const lng = normalizeLongitude(refLng);
  const paddingLength = 8 - shortPrefix.length; // 4 or 2 characters removed
  const resolution = 20 ** (2 - paddingLength / 2); // 1° or 20° per prefix cell
  const halfResolution = resolution / 2;

  const candidate = `${computePlusCode([lng, lat]).slice(0, paddingLength)}${shortPrefix}+${suffix}`;
  const centre = decodePlusCode(candidate);
  if (!centre) return null;

  let [centreLng, centreLat] = centre;
  if (lat + halfResolution < centreLat && centreLat - resolution >= -90) {
    centreLat -= resolution;
  } else if (lat - halfResolution > centreLat && centreLat + resolution <= 90) {
    centreLat += resolution;
  }
  if (lng + halfResolution < centreLng) {
    centreLng -= resolution;
  } else if (lng - halfResolution > centreLng) {
    centreLng += resolution;
  }
  if (centreLng === centre[0] && centreLat === centre[1]) return candidate;

  // Re-encode the shifted centre and keep the caller's original suffix.
  return `${computePlusCode([normalizeLongitude(centreLng), centreLat]).slice(0, 9)}${suffix}`;
}

/**
 * Detects a short Plus Code with a trailing city/locality name.
 * Returns the code and city name separately so the caller can geocode the city.
 */
export function detectShortPlusCodeCity(input: string): { code: string; city: string } | null {
  const trimmed = input.trim();
  const [, code, city] = trimmed.match(SHORT_WITH_CITY) ?? [];
  if (code === undefined || city === undefined) return null;
  return { code: code.toUpperCase(), city: city.trim() };
}

/**
 * Decodes a short Plus Code using a known reference location.
 * Use this once the city/locality has been geocoded to coordinates.
 */
export function decodeShortPlusCode(code: string, refLngLat: LngLat): LngLat | null {
  const fullCode = recoverShortPlusCode(code, refLngLat[1], refLngLat[0]);
  if (!fullCode) return null;
  return decodePlusCode(fullCode);
}

/**
 * Attempts to parse user input as a Plus Code and returns the decoded location.
 * Handles full codes and short codes without a city name: the latter uses
 * `refLngLat` (map center) as the area reference.
 * For short codes WITH a city name, use `detectShortPlusCodeCity` + `decodeShortPlusCode`.
 */
export function parsePlusCodeInput(
  input: string,
  refLngLat?: LngLat,
): { lngLat: LngLat; label: string } | null {
  const label = input.trim().toUpperCase();
  if (!label.includes("+")) return null;
  const lngLat =
    refLngLat && SHORT_ONLY.test(label)
      ? decodeShortPlusCode(label, refLngLat)
      : FULL_CODE.test(label) && decodePlusCode(label);
  return lngLat ? { lngLat, label } : null;
}
