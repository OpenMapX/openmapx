// Server-only context resolution. Keep the boundary data and the LGPL
// opening_hours parser out of browser imports.
import type { LocationContext, OpeningHoursInfo } from "../types/openingHoursInfo";
import { buildOpeningHoursInfo, isOpenNow } from "./openingHours";

const VALID_FOR_MS = 60_000;

function validCountry(code: string | undefined): string | undefined {
  return code && /^[a-z]{2}$/i.test(code) ? code.toLowerCase() : undefined;
}

/**
 * The location with the country a public-holiday rule needs, and the part of it
 * that has holidays of its own: a nation in the United Kingdom, or an overseas
 * territory. Many sources give a territory the code of its country.
 */
async function withHolidayRegion(raw: string, location: LocationContext): Promise<LocationContext> {
  const given = validCountry(location.countryCode);
  if (!/\bPH\b/.test(raw)) return { ...location, countryCode: given };
  // Loaded when first needed: it reads the borders of the world.
  const { feature } = await import("@rapideditor/country-coder");
  const region = feature([location.lon, location.lat], { level: "territory" })?.properties;
  const country = validCountry(region?.country);
  const own = validCountry(region?.iso1A2);
  // Close to a border, what a place says of itself is more exact.
  if (given && given !== own && given !== country) return { ...location, countryCode: given };
  // The holiday data lists the territories of these two as states of theirs.
  const isState = !own || country === "fr" || country === "us";
  return {
    ...location,
    countryCode: isState ? country : own,
    state: location.state ?? (isState ? region?.nameEn : undefined),
  };
}

/** Evaluates the final raw schedule for both list and detail responses. */
export async function currentOpeningHoursInfo(
  raw: string | undefined,
  location: LocationContext,
): Promise<OpeningHoursInfo | undefined> {
  if (!raw) return undefined;
  const info = buildOpeningHoursInfo(raw, await withHolidayRegion(raw, location));
  return info
    ? { ...info, validUntil: new Date(Date.now() + VALID_FOR_MS).toISOString() }
    : undefined;
}

/**
 * Whether a place is open right now by its raw hours; undefined without hours
 * or when they cannot be stated now. For filtering many places, where the full
 * `currentOpeningHoursInfo` would build a week's schedule for each.
 */
export async function currentlyOpen(
  raw: string | undefined,
  location: LocationContext,
): Promise<boolean | undefined> {
  if (!raw) return undefined;
  return isOpenNow(raw, await withHolidayRegion(raw, location));
}
