import { isDemoEngineUrl } from "@openmapx/core/utils/platform-endpoints";
import type { RequestFacts } from "../utils/integration-http-transport";

import { paidOperation } from "./provider-policy";
import type { RemoteBinding } from "./remote-service-binding";
export const transitPaths: Record<string, readonly string[]> = {
  "geocoding-motis": ["/api/v1/geocode", "/api/v1/reverse-geocode"],
  "transit-motis": [
    "/api/v6/plan",
    "/api/v6/refresh-itinerary",
    "/api/v6/stoptimes",
    "/api/v6/trip",
    "/api/v6/stop",
    "/api/v6/map/stops",
    "/api/v1/map/stops",
    "/api/v1/geocode",
    "/api/v1/reverse-geocode",
    "/api/v6/map/trips",
    "/api/v6/one-to-all",
    "/api/v1/rentals",
    "/api/debug/transfers",
  ],
  "live-transit-motis": [
    "/api/v6/map/trips",
    "/api/v6/map/stops",
    "/api/v6/stoptimes",
    "/api/v6/trip",
  ],
  "bike-sharing": ["/api/v1/rentals"],
  "car-sharing": ["/api/v1/rentals"],
  "scooter-sharing": ["/api/v1/rentals"],
};

export interface ProviderSnapshot {
  missingAccounts?: ReadonlyMap<string, ReadonlySet<string>>;
  unusableCatalogues?: ReadonlySet<object>;
  bindings?: ReadonlyMap<object, RemoteBinding>;
  revision: string;
  ready: boolean;
  localOnly: boolean;
  denied: ReadonlySet<string>;
  approved: ReadonlySet<string>;
  blocked: ReadonlySet<string>;
  enabled: ReadonlySet<string>;
}

type Purpose = "use" | "display" | "share" | "acquire" | "discover" | "health" | "query";
export interface ProviderOperation {
  integration: string;
  source: string;
  /** Installed reads use a grant scoped to the verified operation, never a shared source grant. */
  approvalId?: string;
  purpose: Purpose;
  managed?: boolean;
  supported?: boolean;
  revision?: string;
}

export function decideProvider(snapshot: ProviderSnapshot, operation: ProviderOperation) {
  const { integration, source, purpose } = operation;
  const local = ["use", "display", "share"].includes(purpose);
  const reason =
    operation.revision !== undefined && operation.revision !== snapshot.revision
      ? "stale"
      : !snapshot.ready
        ? "unavailable"
        : !snapshot.enabled.has(integration)
          ? "disabled"
          : operation.supported === false
            ? "unsupported"
            : snapshot.missingAccounts?.get(integration)?.has(source)
              ? "account"
              : snapshot.denied.has(source)
                ? "policy"
                : local || operation.managed
                  ? "permitted"
                  : snapshot.localOnly
                    ? "localOnly"
                    : !snapshot.approved.has(operation.approvalId ?? source)
                      ? "approval"
                      : snapshot.blocked.has(integration)
                        ? "policy"
                        : "permitted";
  return {
    allowed: reason === "permitted",
    reason,
    purpose,
    revision: snapshot.revision,
    recipient: local ? "none" : operation.managed ? "managed" : "external",
    receipt: operation.approvalId ?? source,
  };
}
export function publicReason(decision: ReturnType<typeof decideProvider>) {
  return decision.reason;
}

// These descriptors cover the complete request, including health endpoints.
// Attribution links and manifest apiHosts are never request authority.
const feeds = [
  {
    source: "nextbike",
    owners: ["bike-sharing"],
    host: "maps.nextbike.net",
    paths: ["/maps/nextbike-live.json"],
    parameters: ["city"],
  },
  {
    source: "noaa-co-ops",
    owners: ["knowledge-noaa-tides", "overlay-nautical"],
    host: "api.tidesandcurrents.noaa.gov",
    paths: [
      "/mdapi/prod/webapi/stations.json",
      "/mdapi/prod/webapi/stations/8518750.json",
      "/api/prod/",
      "/api/prod/datagetter",
    ],
    parameters: [
      "type",
      "units",
      "application",
      "station",
      "product",
      "date",
      "begin_date",
      "range",
      "interval",
      "datum",
      "time_zone",
      "format",
    ],
  },
  {
    source: "bright-sky",
    owners: ["weather-bright-sky"],
    host: "api.brightsky.dev",
    paths: ["/", "/current_weather", "/weather"],
    parameters: ["lat", "lon", "date", "last_date", "tz"],
  },
];
export function feedDefinition(source: string) {
  return feeds.find((rule) => rule.source === source);
}

export function matchFeed(
  integration: string,
  source: string,
  url: URL,
  request: RequestFacts,
): "query" | "acquire" | "health" | null {
  const rule = feedDefinition(source);
  if (
    !rule?.owners.includes(integration) ||
    url.origin !== `https://${rule.host}` ||
    request.method !== "GET" ||
    request.hasBody ||
    !rule.paths.includes(url.pathname)
  )
    return null;
  const q = url.searchParams;
  for (const [key, value] of q)
    if (!rule.parameters.includes(key) || value.length > 80 || q.getAll(key).length !== 1)
      return null;
  if (source === "nextbike")
    return q.size === 0 ? "acquire" : q.get("city") === "99999999" ? "health" : null;
  if (source === "noaa-co-ops") {
    if (url.pathname.endsWith("/stations.json"))
      return !q.size ||
        (q.size === 3 &&
          ["waterlevels", "tidepredictions", "currents", "currentpredictions"].includes(
            q.get("type") ?? "",
          ) &&
          q.get("units") === "english" &&
          q.get("application") === "OpenMapX")
        ? "acquire"
        : null;
    if (url.pathname !== "/api/prod/datagetter") return !q.size ? "health" : null;
    if (
      !/^[A-Za-z0-9_-]{1,24}$/.test(q.get("station") ?? "") ||
      q.get("application") !== "OpenMapX" ||
      q.get("time_zone") !== "gmt" ||
      q.get("format") !== "json" ||
      q.get("units") !== "english"
    )
      return null;
    if (q.get("product") === "predictions")
      return q.size === 10 &&
        q.get("datum") === "MLLW" &&
        /^(hilo|30)$/.test(q.get("interval") ?? "") &&
        /^\d{8}$/.test(q.get("begin_date") ?? "") &&
        /^\d{1,3}$/.test(q.get("range") ?? "")
        ? "query"
        : null;
    if (q.get("date") !== "latest") return null;
    return (q.size === 8 && q.get("product") === "water_level" && q.get("datum") === "MLLW") ||
      (q.size === 7 &&
        ["wind", "air_pressure", "water_temperature", "air_temperature"].includes(
          q.get("product") ?? "",
        ))
      ? "query"
      : null;
  }
  if (url.pathname === "/") return !q.size ? "health" : null;
  return ["lat", "lon"].every((key) => /^-?\d+(?:\.\d+)?$/.test(q.get(key) ?? "")) ? "query" : null;
}

// Additional built-in feeds whose publishers also host the operation. Treat
// their public credit and a declared apiHosts entry as documentation only.
const readPaths: Record<string, [string, string, RegExp]> = {
  "dfo-iwls": [
    "knowledge-tides-canada",
    "api-iwls.dfo-mpo.gc.ca",
    /^\/api\/v1\/stations(?:\/[a-zA-Z0-9_-]+\/data)?$/,
  ],
  "kartverket-sehavniva": ["knowledge-tides-norway", "vannstand.kartverket.no", /^\/tideapi\.php$/],
  "refuges-info": ["overlay-hiking", "www.refuges.info", /^\/api\/bbox$/],
  "sensor-community": [
    "overlay-environment",
    "data.sensor.community",
    /^\/airrohr\/v1\/filter\/box=[0-9.,-]+&type=[a-zA-Z0-9_-]+$/,
  ],
  "loom-tiles": [
    "overlay-schematic-transit",
    "loom.cs.uni-freiburg.de",
    /^\/tiles\/(tram|subway-lightrail|rail-commuter|rail)\/(geo|octi|orthorad)\/\d+\/\d+\/\d+\.mvt$/,
  ],
  flickr: ["photos-flickr", "api.flickr.com", /^\/services\/rest\/$/],
  wikimedia: ["photos-wikimedia", "commons.wikimedia.org", /^\/w\/api\.php$/],
  "nasa-gibs": [
    "overlay-satellite",
    "gibs.earthdata.nasa.gov",
    /^\/(?:wmts\/epsg3857\/best\/|legends\/)[\w/.:-]+$/,
  ],
  tomtom: [
    "overlay-traffic-tomtom",
    "api.tomtom.com",
    /^\/traffic\/map\/4\/tile\/flow\/relative-delay\/\d+\/\d+\/\d+\.png$/,
  ],
  "eccc-aqhi-geomet": [
    "air-quality-eccc",
    "api.weather.gc.ca",
    /^\/collections\/aqhi-(observations|forecasts)-realtime\/items$/,
  ],
  "uk-air-current-site-levels": [
    "air-quality-uk-air",
    "uk-air.defra.gov.uk",
    /^\/assets\/rss\/current_site_levels\.xml$/,
  ],
  opensensemap: ["overlay-environment", "api.opensensemap.org", /^\/(boxes)?$/],
  openaq: [
    "overlay-air-quality",
    "api.openaq.org",
    /^\/v3\/(licenses|locations(\/\d+(\/latest)?)?|sensors\/\d+\/hours)$/,
  ],
  "ioc-sealevel": ["knowledge-tides-ioc", "www.ioc-sealevelmonitoring.org", /^\/service\.php$/],
  "wsv-pegelonline": [
    "knowledge-tides-pegelonline",
    "www.pegelonline.wsv.de",
    /^\/webservices\/rest-api\/v2\/((waters|stations)\.json|stations\/[\w-]+\/W\/measurements\.json)$/,
  ],
  "barrelman-landmarks": ["landmark-models-barrelman", "landmarks.barrelman.dev", /^\/api\/v1\//],
  "open-landmarks": [
    "landmark-models-open-landmarks",
    "open-landmarks.benmaps.fr",
    /^\/(api|models|data|landmarks)\//,
  ],
  "delfi-siri-et-rhein-ruhr": [
    "live-transit-delfi-siri",
    "stc.traines.eu",
    /^\/mirror\/german-delfi-siri\/rhein-ruhr\/latest-rhein-ruhr\.siri\.xml$/,
  ],
};
export function reviewedRead(id: string, source: string, url: URL) {
  if (source === "wikipedia" && wikipediaReaders.has(id)) {
    const language = url.hostname.split(".")[0] ?? "";
    return (
      language.length <= 32 &&
      /^[a-z]{2,12}(?:-[a-z0-9]{1,12})*$/.test(language) &&
      url.hostname === `${language}.wikipedia.org` &&
      summaryPath.test(url.pathname)
    );
  }
  return readRules(id, source).some(
    ([host, pattern]) => host === url.hostname && pattern.test(url.pathname),
  );
}

/** Features that read a place's own website through `readVenueWebsite`. */
const venueReaders = new Set(["hotels", "restaurants"]);
const wikipediaReaders = new Set(["knowledge-wikipedia", "knowledge-wikidata"]);
const summaryPath = /^\/api\/rest_v1\/page\/summary\/[^/]+$/;

const ourAirportsFiles =
  /^\/ourairports-data\/(airports|runways|airport-frequencies|navaids)\.csv$/;

// Each row belongs to a specific consumer, even when two operations share an account.
const sharedReads: [string, string, string, RegExp][] = [
  [
    "transit-tfl",
    "tfl",
    "api.tfl.gov.uk",
    /^\/(StopPoint(\/Search\/[^/]+|\/[^/]+(\/(Arrivals|Disruption))?)?|Line\/[^/]+\/(Status|Route\/Sequence\/(inbound|outbound)))$/,
  ],
  [
    "geocoding-db-ris",
    "db-ris-stations",
    "apis.deutschebahn.com",
    /^\/db\/apis\/ris-stations\/v1\/(stop-places\/(by-name\/[^/]+|by-position|\d+)|(platforms|connecting-times)\/\d+|local-services\/by-key)$/,
  ],
  ["knowledge-ourairports", "ourairports", "davidmegginson.github.io", ourAirportsFiles],
  ["overlay-ourairports", "ourairports", "davidmegginson.github.io", ourAirportsFiles],
  [
    "geocoding-entur",
    "entur-geocoder",
    "api.entur.io",
    /^\/geocoder\/v3\/(autocomplete|reverse|place)$/,
  ],
  ["transit-entur", "entur-geocoder", "api.entur.io", /^\/geocoder\/v3\/autocomplete$/],
  [
    "transit-entur",
    "entur-nsr",
    "api.entur.io",
    /^\/stop-places\/v1\/read\/(stop-places\/[^/]+(\/(children|parkings))?|quays\/[^/]+(\/stop-place)?|(fare-zones|topographic-places)\/[^/]+)$/,
  ],
  ["transit-irail", "irail", "api.irail.be", /^\/v1\/(stations|liveboard|connections|vehicle)$/],
  [
    "transit-mbta",
    "mbta",
    "api-v3.mbta.com",
    /^\/(stops(\/[^/]+)?|predictions|vehicles|alerts|facilities)$/,
  ],
  [
    "transit-transitland",
    "transitland",
    "transit.land",
    /^\/api\/v2\/rest\/(routes|feeds|stops(\/[^/]+\/departures)?)$/,
  ],
  ["knowledge-wikidata", "wikimedia-commons", "commons.wikimedia.org", /^\/w\/api\.php$/],
  ["knowledge-wikipedia", "wikimedia-commons", "commons.wikimedia.org", /^\/w\/api\.php$/],
  ["photos", "wikimedia-commons", "commons.wikimedia.org", /^\/w\/api\.php$/],
  ["poi-search", "wikimedia-commons-logos", "commons.wikimedia.org", /^\/w\/api\.php$/],
  ["overlay-nautical", "openseamap", "tiles.openseamap.org", /^\/seamark\/\d+\/\d+\/\d+\.png$/],
  ["overlay-nautical", "openseamap", "depth.openseamap.org", /^\/geoserver\/openseamap\/wms$/],
  ["overlay-nautical", "gebco", "wms.gebco.net", /^\/mapserv$/],
  [
    "overlay-nautical",
    "noaa-ncds",
    "gis.charttools.noaa.gov",
    /^\/arcgis\/rest\/services\/MCS\/NOAAChartDisplay\/MapServer(\/exts\/MaritimeChartService\/WMSServer)?$/,
  ],
  ["overlay-nautical", "kartverket-sjokart", "wms.geonorge.no", /^\/skwms1\/wms\.sjokartraster2$/],
  ["overlay-nautical", "dfo-iwls", "api-iwls.dfo-mpo.gc.ca", /^\/api\/v1\/stations$/],
  ["overlay-nautical", "ioc-sealevel", "www.ioc-sealevelmonitoring.org", /^\/service\.php$/],
  ["overlay-nautical", "kartverket-sehavniva", "vannstand.kartverket.no", /^\/(tideapi\.php)?$/],
  [
    "overlay-nautical",
    "wsv-pegelonline",
    "www.pegelonline.wsv.de",
    /^\/webservices\/rest-api\/v2\/(stations|waters)\.json$/,
  ],
  [
    "transit-dynamic-registry",
    "jsdelivr",
    "data.jsdelivr.com",
    /^\/v1\/packages\/gh\/public-transport\/transport-apis@[a-f0-9]{40}$/,
  ],
  [
    "transit-dynamic-registry",
    "jsdelivr",
    "cdn.jsdelivr.net",
    /^\/gh\/public-transport\/transport-apis@[a-f0-9]{40}\/data\/[\w/-]+\.json$/,
  ],
  [
    "transit-dynamic-registry",
    "github",
    "api.github.com",
    /^\/repos\/public-transport\/transport-apis\/git\/trees\/[a-f0-9]{40}$/,
  ],
  [
    "transit-dynamic-registry",
    "github",
    "raw.githubusercontent.com",
    /^\/public-transport\/transport-apis\/[a-f0-9]{40}\/(readme\.md|data\/[\w/-]+\.json)$/,
  ],
  [
    "weather-openweathermap",
    "openweathermap",
    "api.openweathermap.org",
    /^\/data\/2\.5\/(weather|forecast)$/,
  ],
  [
    "overlay-weather",
    "openweathermap",
    "tile.openweathermap.org",
    /^\/map\/[\w-]+\/\d+\/\d+\/\d+\.png$/,
  ],
  ["overlay-weather", "rainviewer", "api.rainviewer.com", /^\/public\/weather-maps\.json$/],
  [
    "overlay-weather",
    "rainviewer",
    "tilecache.rainviewer.com",
    /^\/v2\/(?:radar|satellite)\/[\w./-]+\.png$/,
  ],
  ["hotels", "wikidata", "www.wikidata.org", /^\/wiki\/Special:EntityData\/Q\d+\.json$/],
  ["knowledge-wikidata", "wikidata", "www.wikidata.org", /^\/w\/api\.php$/],
  ["street-level-imagery-mapillary", "mapillary", "graph.mapillary.com", /^\/(images|\d+)$/],
  ["photos-mapillary", "mapillary", "graph.mapillary.com", /^\/images$/],
  [
    "street-level-imagery-mapillary",
    "mapillary",
    "tiles.mapillary.com",
    /^\/maps\/vtp\/mly1_public\/2\/\d+\/\d+\/\d+$/,
  ],
  ["photos-panoramax", "panoramax", "api.panoramax.xyz", /^\/api\/search$/],
  [
    "street-level-imagery-panoramax",
    "panoramax",
    "api.panoramax.xyz",
    /^\/api\/(?:search|pictures\/[\w-]+|map\/\d+\/\d+\/\d+\.mvt)$/,
  ],
];

// Queries that a publisher only takes as a request body. Each address is exact.
const reviewedQueries: [string, string, string][] = [
  ["transit-entur", "entur-journey-planner", "https://api.entur.io/journey-planner/v3/graphql"],
  ["transit-entur", "entur-vehicles", "https://api.entur.io/realtime/v2/vehicles/graphql"],
  [
    "live-transit-entur",
    "entur-live-situations",
    "https://api.entur.io/journey-planner/v3/graphql",
  ],
  [
    "live-transit-entur",
    "entur-live-vehicles",
    "https://api.entur.io/realtime/v2/vehicles/graphql",
  ],
];
export function reviewedQuery(id: string, source: string, url: URL) {
  return queryRules(id, source).includes(url.href);
}
function queryRules(id: string, source: string) {
  return reviewedQueries
    .filter(([owner, product]) => owner === id && product === source)
    .map(([, , address]) => address);
}

// Suppliers whose records another source's service returns. They are credited
// with each result and never contacted, so that service's approval covers them.
const suppliedThrough = new Map([
  ["entur-geocoder-nsr", "entur-geocoder"],
  ["entur-geocoder-osm", "entur-geocoder"],
  ["entur-geocoder-kartverket-addresses", "entur-geocoder"],
  ["entur-geocoder-kartverket-place-names", "entur-geocoder"],
  ["entur-geocoder-custom-poi", "entur-geocoder"],
]);
/** The source whose service delivers this one's data: itself, unless it is only a supplier. */
export function deliveringSource(source: string) {
  return suppliedThrough.get(source) ?? source;
}

function readRules(id: string, source: string): [string, RegExp][] {
  const rule = Object.hasOwn(readPaths, source) ? readPaths[source] : undefined;
  if (rule && rule[0] === id) return [[rule[1], rule[2]]];
  return sharedReads
    .filter(([owner, product]) => owner === id && product === source)
    .map(([, , host, pattern]) => [host, pattern]);
}

// A static extension binding cannot substitute for a reviewed product,
// credential, quota or contact agreement on one of the host's own providers.
const reservedHosts = new Set([
  ...feeds.map(({ host }) => host),
  ...Object.values(readPaths).map(([, host]) => host),
  ...sharedReads.map(([, , host]) => host),
  ...reviewedQueries.map(([, , address]) => new URL(address).hostname),
  "api.liteapi.travel",
]);
export function reservedProviderDestination(url: URL) {
  return (
    isDemoEngineUrl(url.href) ||
    reservedHosts.has(url.hostname) ||
    [
      "tile.openstreetmap.org",
      "stadiamaps.com",
      "transitous.org",
      "overpass.ch",
      "maptiler.com",
      "mangrove.reviews",
      "wikipedia.org",
    ].some((domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`))
  );
}

export function operationReceipt(id: string, source: string) {
  const feed = feedDefinition(source);
  if (feed) return feed.owners.includes(id) ? feed : undefined;
  if (source === "wikipedia" && wikipediaReaders.has(id))
    return ["language.wikipedia.org", summaryPath.source];
  if (source === "venue-website")
    return venueReaders.has(id) ? ["website named by the place", "/robots.txt", "page"] : undefined;
  const rows = readRules(id, source).map(([host, pattern]) => [host, pattern.source]);
  const queries = queryRules(id, source).map((address) => ["POST", address]);
  return rows.length || queries.length ? [...rows, ...queries] : undefined;
}

// Dedicated guards validate methods, credentials and products in allowProviderRequest.
// A manifest credit by itself has no corresponding hosted operation.
export function supportsOperation(id: string, credited: string): boolean {
  const source = deliveringSource(credited);
  if (source === "transitous") return Object.hasOwn(transitPaths, id);
  if (paidOperation(id)?.source === source) return true;
  if (source === "maptiler") return id === "geocoding-maptiler";
  if (source === "liteapi") return id === "hotels";
  if (source === "mangrove" || source === "mangrove-signer") return id === "reviews-mangrove";
  return operationReceipt(id, source) !== undefined;
}

const accountFields = new Map<string, string[]>([
  ["mbta", ["apiKey"]],
  ["transitland", ["apiKey"]],
  ["flickr", ["apiKey"]],
  ["mapillary", ["accessToken"]],
  ["maptiler", ["apiKey"]],
  ["openaq", ["openAqApiKey"]],
  ["liteapi", ["liteApiKey"]],
  ["mangrove-signer", ["signerClientId", "signerRedirectUri"]],
  ["openweathermap", ["apiKey"]],
  ["tfl", ["apiKey"]],
  ["db-ris-stations", ["clientId", "apiKey"]],
]);

export function missingAccounts(
  owners: readonly {
    id: string;
    config?: Record<string, unknown>;
    manifest: { dataSources?: readonly { sourceId: string }[] };
  }[],
) {
  const missing = new Map<string, Set<string>>();
  for (const owner of owners) {
    const absent = new Set<string>();
    for (const { sourceId } of owner.manifest.dataSources ?? []) {
      if (sourceId === "maptiler" && process.env.MAPTILER_API_KEY?.trim()) continue;
      const fields =
        owner.id === "overlay-weather" && sourceId === "openweathermap"
          ? ["owmApiKey"]
          : (accountFields.get(sourceId) ?? []);
      if (
        fields.some((key) => {
          const value = owner.config?.[key];
          return typeof value !== "string" || !value.trim();
        }) ||
        (sourceId === "tomtom" && !process.env.TOMTOM_TRAFFIC_KEY?.trim())
      )
        absent.add(sourceId);
    }
    if (absent.size) missing.set(owner.id, absent);
  }
  return missing;
}
