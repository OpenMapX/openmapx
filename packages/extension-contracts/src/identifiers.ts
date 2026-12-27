import z from "zod/v4";

// The portable package cannot import the host. A host test checks these names
// against the admin routes and both built-in manifest directories.
// Built-in integrations use openmapx-. Service IDs cannot start with that
// network alias prefix, so reserve each built-in service explicitly.
const reservedIds = new Set([
  "core",
  "openmapx",
  "catalog",
  "install",
  "install-preview",
  "installed",
  "refresh-catalog",
  "retained",
  "sources",
  "air-quality",
  "air-quality-eccc",
  "air-quality-uk-air",
  "api",
  "backup-target-s3",
  "bike-sharing",
  "border-crossings",
  "brouter",
  "car-sharing",
  "data-manager",
  "data-source",
  "dawarich-app",
  "dawarich-postgis",
  "dawarich-redis",
  "dawarich-sidekiq",
  "elasticsearch",
  "ev-charging",
  "flights",
  "food-delivery",
  "fuel",
  "geocoding",
  "geocoding-db-ris",
  "geocoding-entur",
  "geocoding-maptiler",
  "geocoding-motis",
  "geocoding-nominatim",
  "geocoding-pelias",
  "geocoding-photon",
  "geors",
  "hotels",
  "knowledge-marine-weather",
  "knowledge-noaa-tides",
  "knowledge-ourairports",
  "knowledge-overture",
  "knowledge-sun-time",
  "knowledge-tides-canada",
  "knowledge-tides-ioc",
  "knowledge-tides-norway",
  "knowledge-tides-pegelonline",
  "knowledge-wikidata",
  "knowledge-wikipedia",
  "landmark-models",
  "landmark-models-barrelman",
  "landmark-models-open-landmarks",
  "live-transit-db-ris",
  "live-transit-delfi-siri",
  "live-transit-entur",
  "live-transit-motis",
  "live-transit-siri-sx-ch",
  "local-ai",
  "map-details",
  "martin",
  "message-signs",
  "motis",
  "motis-feed-proxy",
  "motis-staging",
  "nominatim",
  "ops-agent",
  "osrm",
  "otp",
  "overlay-3d-buildings",
  "overlay-air-quality",
  "overlay-ambient-places",
  "overlay-cycling",
  "overlay-earthquakes",
  "overlay-environment",
  "overlay-hiking",
  "overlay-live-transit",
  "overlay-natural-events",
  "overlay-nautical",
  "overlay-ourairports",
  "overlay-satellite",
  "overlay-schematic-transit",
  "overlay-sun-time",
  "overlay-tool-measurement",
  "overlay-tool-travel-time",
  "overlay-traffic-flow",
  "overlay-traffic-tomtom",
  "overlay-transit",
  "overlay-weather",
  "overlay-weather-alerts",
  "overlay-wildfires",
  "overlay-winter-sports",
  "overpass",
  "parking",
  "pelias",
  "pelias-pip",
  "pelias-placeholder",
  "photon",
  "photos",
  "photos-flickr",
  "photos-mapillary",
  "photos-panoramax",
  "photos-wikimedia",
  "poi-overpass",
  "poi-overture",
  "poi-search",
  "postgis",
  "redis",
  "redis-control",
  "regol-server",
  "restaurants",
  "reviews",
  "reviews-mangrove",
  "ride-deeplink",
  "ride-gofs",
  "ride-hailing",
  "ride-partner",
  "road-conditions",
  "road-maintenance",
  "road-weather",
  "routing",
  "routing-brouter",
  "routing-osrm",
  "routing-valhalla",
  "scooter-sharing",
  "search-nlp",
  "search-notable-places",
  "search-osm-aliases",
  "search-suggestions",
  "street-level-imagery-mapillary",
  "street-level-imagery-panoramax",
  "tachyon",
  "tileserver",
  "traefik",
  "transit",
  "transit-dynamic-registry",
  "transit-entur",
  "transit-irail",
  "transit-mbta",
  "transit-mobility-database",
  "transit-motis",
  "transit-opentransportdata-ch",
  "transit-otp",
  "transit-overpass",
  "transit-ris-routing",
  "transit-tfl",
  "transit-transitland",
  "transitous-runner",
  "valhalla",
  "weather",
  "weather-bright-sky",
  "weather-met-norway",
  "weather-open-meteo",
  "weather-open-meteo-air-quality",
  "weather-openweathermap",
  "web",
  "webcam",
  "well-known",
]);

/** The shared authoring and installation diagnostic for a platform-owned id. */
export function reservedIdError(id: string): string | undefined {
  return id.startsWith("openmapx-") || reservedIds.has(id)
    ? `Id "${id}" is reserved by OpenMapX`
    : undefined;
}

const SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SLUG_MESSAGE = "lowercase slug, hyphen-separated, no leading/trailing/double hyphen";

/** Region-first feed/source id: a lowercase, hyphen-separated slug. */
export const feedIdSchema = z.string().regex(SLUG_PATTERN, SLUG_MESSAGE);

/**
 * Longest extension, service or integration id. A service id becomes the
 * network alias and container name `openmapx-<id>`, which must fit one
 * 63-character DNS label.
 */
export const COMPONENT_ID_MAX_LENGTH = 48;

/**
 * The component id grammar as one pattern, length included, for code that
 * checks an id with a plain regular expression or a schema library of its own.
 */
export const COMPONENT_ID_PATTERN = /^(?=.{1,48}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Whether a value is a valid extension, service or integration id. */
export function isComponentId(value: unknown): value is string {
  return (
    typeof value === "string" && value.length <= COMPONENT_ID_MAX_LENGTH && SLUG_PATTERN.test(value)
  );
}

/**
 * PostgreSQL schema owned by one installed integration. The `ext_` prefix plus
 * a 48-character id stays within PostgreSQL's 63-byte identifier limit, and
 * the lowercase alphabet keeps the name valid without quoting.
 */
export const EXTENSION_SCHEMA_PATTERN = /^ext_[a-z0-9_]{1,48}$/;

/** The schema name of an integration: `ext_` and its id with hyphens as underscores. */
export function extensionSchemaName(integrationId: string): string {
  if (!isComponentId(integrationId)) throw new Error("Invalid integration id");
  return `ext_${integrationId.replaceAll("-", "_")}`;
}

/** Extension, service and integration id: a lowercase slug of at most 48 characters. */
export const componentIdSchema = z
  .string()
  .max(COMPONENT_ID_MAX_LENGTH, `at most ${COMPONENT_ID_MAX_LENGTH} characters`)
  .regex(SLUG_PATTERN, SLUG_MESSAGE);
