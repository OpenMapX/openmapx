// Server-only context resolution. Keep the boundary data and the LGPL
// opening_hours parser out of browser imports.
import type { LocationContext, OpeningHoursInfo } from "../types/openingHoursInfo";
import { buildOpeningHoursInfo, isOpenNow, isOpenThroughout } from "./openingHours";

const VALID_FOR_MS = 60_000;

function validCountry(code: string | undefined): string | undefined {
  return code && /^[a-z]{2}$/i.test(code) ? code.toLowerCase() : undefined;
}

/**
 * The location with the country and state a public-holiday rule needs. Many sources
 * give an overseas territory the code of its country.
 */
async function withHolidayRegion(raw: string, location: LocationContext): Promise<LocationContext> {
  const given = validCountry(location.countryCode);
  if (!/\bPH\b/.test(raw)) return { ...location, countryCode: given };
  // Loaded when first needed: they read the borders of the world and its states.
  const [{ feature }, { holidayStateAt }] = await Promise.all([
    import("@rapideditor/country-coder"),
    import("./holidayStates"),
  ]);
  const { lat, lon } = location;
  const region = feature([lon, lat], { level: "territory" })?.properties;
  const own = validCountry(region?.iso1A2);
  const parent = validCountry(region?.country);
  const within = (countryCode: string | undefined, state?: string): LocationContext => ({
    ...location,
    countryCode,
    state:
      location.state ?? state ?? (countryCode ? holidayStateAt(countryCode, lon, lat) : undefined),
  });
  // Close to a border, what a place says of itself is more exact.
  if (given && given !== own && given !== parent) return within(given);
  // The holiday data lists the territories of these two as states of theirs.
  if (own && (parent === "fr" || parent === "us")) return within(parent, `${parent}-${own}`);
  // The nations of the United Kingdom have no code here.
  if (!own && parent === "gb") return within(parent, region?.nameEn);
  // Ceuta and Melilla share a code, but are two states of Spain.
  return within(own === "ea" ? parent : (own ?? parent));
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

/**
 * Whether a place stays open by its raw hours from one instant until another;
 * undefined without hours or when they cannot be stated for part of that time.
 */
export async function openThroughout(
  raw: string | undefined,
  from: Date,
  until: Date,
  location: LocationContext,
): Promise<boolean | undefined> {
  if (!raw) return undefined;
  return isOpenThroughout(raw, from, until, await withHolidayRegion(raw, location));
}
