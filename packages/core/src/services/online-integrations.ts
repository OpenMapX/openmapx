/**
 * Integrations that contact someone outside the instance start switched off.
 * The guided setup lists the ones the administrator chose in this variable,
 * as comma-separated `<integration id>` or `<integration id>.<option>` entries.
 * It only changes what is on by default: a switch saved in Admin wins, and so
 * does `INTEGRATION_<ID>_ENABLED`.
 */
export const ONLINE_INTEGRATIONS_ENV = "OPENMAPX_ONLINE_INTEGRATIONS";

export interface RecommendedOnlineService {
  /** The feature, as the setup names it. */
  feature: string;
  /** Who receives the requests, and what they carry. */
  recipient: string;
  entries: readonly string[];
}

/**
 * What the guided setup offers to switch on. Each service works without an
 * account, none forbids commercial use, and the server asks them, so that no
 * visitor's address reaches them.
 */
export const RECOMMENDED_ONLINE_SERVICES: readonly RecommendedOnlineService[] = [
  {
    feature: "Weather",
    recipient: "Bright Sky (data of the German weather service): position of the forecast",
    entries: ["weather-bright-sky"],
  },
  {
    feature: "Photos, descriptions and brand logos",
    recipient: "Wikimedia (Wikipedia, Wikidata, Commons): the place opened and its position",
    entries: [
      "knowledge-wikidata",
      "knowledge-wikipedia",
      "photos-wikimedia",
      "photos.osmImages",
      "poi-search.brandLogos",
    ],
  },
  {
    feature: "Street-level pictures",
    recipient: "Panoramax: the map area viewed and the pictures opened",
    entries: ["photos-panoramax", "street-level-imagery-panoramax"],
  },
  {
    feature: "Reviews",
    recipient: "Mangrove: the place opened, and reviews people publish",
    entries: ["reviews-mangrove"],
  },
  {
    feature: "Menus and booking links",
    recipient: "Wikidata and the website of the restaurant or hotel opened",
    entries: ["hotels.onlineLookup", "restaurants.onlineLookup"],
  },
  {
    feature: "Tides and water levels",
    recipient: "authorities in the USA, Canada, Norway and Germany: the station near a place",
    entries: [
      "knowledge-noaa-tides",
      "knowledge-tides-canada",
      "knowledge-tides-norway",
      "knowledge-tides-pegelonline",
    ],
  },
  {
    feature: "Airport details",
    recipient: "OurAirports: nothing about visitors, the server loads the whole list",
    entries: ["knowledge-ourairports", "overlay-ourairports"],
  },
  {
    feature: "Satellite pictures by date",
    recipient: "NASA: the map area viewed",
    entries: ["overlay-satellite"],
  },
];

/** The entries of `OPENMAPX_ONLINE_INTEGRATIONS`. */
export function onlineIntegrationEntries(
  env: Readonly<Record<string, string | undefined>>,
): ReadonlySet<string> {
  return new Set(
    (env[ONLINE_INTEGRATIONS_ENV] ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
}
