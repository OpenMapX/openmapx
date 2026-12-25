/**
 * Country-aware address formatting using @fragaria/address-formatter.
 *
 * House number position (before/after street name), postcode placement, and
 * whether the state/region is shown vary by country. The underlying formatter
 * picks a template from `country_code`, so the whitelist below intentionally
 * keeps `state` + `country_code` to support US-style "San Francisco, CA 94102"
 * output globally — the formatter derives `state_code` from `state` +
 * `country_code`, unless `fullState` asks for the state's name there.
 */

import formatter from "@fragaria/address-formatter";
import type { PlaceAddressComponents } from "@openmapx/core";
import { sanitizeAddressComponents } from "@openmapx/core/places/addressEvidence";

export interface AddressComponents extends PlaceAddressComponents {}

interface AddressFormatter {
  format(components: Record<string, string>, options: Record<string, unknown>): string[];
}

// Only these keys are forwarded to the underlying formatter. Nominatim returns
// many extra fields (ISO3166-2-lvl4 → "DE-BE", amenity/bar/shop POI names,
// suburb, borough, neighbourhood, …) that the OpenCage formatter doesn't
// recognize; unrecognized keys get dumped into the `attention` placeholder
// which prefixes the output.
const FORMATTER_KEYS = [
  "house",
  "road",
  "house_number",
  "postcode",
  "city",
  "state",
  "country",
  "country_code",
] as const;

/**
 * Stands for the street while the formatter runs: the names it shortens, such
 * as "County Durham", can begin a street's name as well.
 */
const STREET = "\u00a7";
/** Stands for the house number where a comma of its own, as in "12,14", has to stay. */
const NUMBER = "\u00b6";

function runFormatter(
  input: AddressComponents,
  { fullState, ...options }: { appendCountry: boolean; fullState?: boolean },
): string[] {
  const components = sanitizeAddressComponents(input);
  // Collapse Nominatim's city fallbacks (town/village/municipality) into `city`
  // so the template's {{{city}}} slot renders for rural addresses too.
  const city = components.city ?? components.town ?? components.village ?? components.municipality;

  // Place-based addresses use the same country-specific number ordering as roads.
  // Keep the evidence's `place` intact; only adapt the formatter input.
  const source: Record<string, string | undefined> = {
    ...components,
    city,
    road: components.road || components.place,
  };

  const clean: Record<string, string> = {};
  for (const key of FORMATTER_KEYS) {
    const v = source[key];
    if (typeof v === "string" && v.trim().length > 0) clean[key] = v.trim();
  }
  const street = clean.road;
  if (street) clean.road = STREET;
  if (fullState && clean.state) clean.state_code = clean.state;

  // Where a part is missing, some templates still write the dash or full stop beside it.
  return (formatter as unknown as AddressFormatter)
    .format(clean, { output: "array", ...options })
    .map((line) => line.replace(/(?:^|\s+)[-.]$/u, "").replace(STREET, () => street ?? ""))
    .filter(Boolean);
}

/**
 * Format address components into a single-line, country-appropriate string.
 * House number position is determined by `country_code` (e.g. DE → after street,
 * US/AU → before street). Falls back to street-first when country is unknown.
 */
export function formatAddress(
  components: AddressComponents,
  options: { appendCountry?: boolean } = {},
): string {
  const road = components.road?.trim();
  const place = components.place?.trim();
  const house = components.house?.trim();
  const full = components.full?.trim();
  if (full && !road && !place && !house) return full;
  return runFormatter(components, { appendCountry: options.appendCountry ?? true }).join(", ");
}

/**
 * Format just the street line — "Kinderhauser Straße 40" (DE) or
 * "40 Main Street" (US). House-number/street order is country-dependent, so we
 * reuse the formatter rather than concatenating by hand. Returns "" when there
 * is no street to render.
 *
 * Used to derive a display name for address-type places (buildings, house
 * numbers) that have no POI name of their own — without this, Nominatim's
 * `display_name` leads with the bare house number in DE/AT/CH ("40, …"), so a
 * naive `display_name.split(",")[0]` yields just "40".
 *
 * The line is one part of an address, so it has no comma of its own as in
 * "Calle Mayor, 12".
 */
export function formatStreetLine(components: AddressComponents): string {
  const { road, house_number, country_code } = sanitizeAddressComponents(components);
  if (!road) return "";
  return (
    runFormatter(
      { road: STREET, house_number: house_number && NUMBER, country_code },
      { appendCountry: false },
    )
      // A few templates write the number on a line of its own, and those of
      // overseas territories name the territory.
      .filter((line) => line.includes(STREET) || line.includes(NUMBER))
      .join(" ")
      .replace(",", "")
      .replace(NUMBER, () => house_number ?? "")
      .replace(STREET, () => road)
  );
}

/** The town with its postcode, in the order of the country: "10117 Berlin", "London, SW1A 2AA". */
function formatTownLine({ city, postcode, state, country_code }: AddressComponents): string {
  // Beside a postcode the country decides whether its addresses name the state;
  // without one the state tells Neustadt from Neustadt.
  if (!city || !postcode) return [postcode, city, state].filter(Boolean).join(", ");
  const line = runFormatter(
    { city, postcode, state, country_code },
    { appendCountry: false, fullState: true },
  ).join(", ");
  // The templates of countries without postcodes leave them out.
  return line.includes(postcode) ? line : `${postcode} ${city}`;
}

/**
 * Everything a search result can be told apart by, since both people and the
 * ranking read it: ten streets in Berlin are called Hauptstraße, so the postcode
 * or the district typed has to be there to match. "" when nothing is known.
 */
export function formatResultLabel({
  name,
  district,
  ...components
}: AddressComponents & { name?: string; district?: string }): string {
  const { road, state, country, country_code } = components;
  const city =
    components.city ??
    components.town ??
    components.village ??
    components.municipality ??
    components.county;
  // On its own a postcode names nothing: it completes a street or a town.
  const postcode = (road || city) && components.postcode !== name ? components.postcode : undefined;
  const street = formatStreetLine(components);
  return [
    name,
    // A square or a station entrance is often named after the street it is in.
    street !== name && street,
    district !== name && district !== city && district,
    formatTownLine({
      city,
      postcode,
      state: state !== city && state !== name ? state : undefined,
      country_code,
    }),
    country,
  ]
    .filter(Boolean)
    .join(", ");
}
