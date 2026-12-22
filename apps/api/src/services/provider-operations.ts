import type { RequestFacts } from "../utils/integration-http-transport";

import type { RemoteBinding } from "./remote-service-binding";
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
                    : !snapshot.approved.has(source)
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
    receipt: source,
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
      q.get("time_zone") !== "lst_ldt" ||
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
  "sunrise-sunset": ["knowledge-sun-time", "api.sunrise-sunset.org", /^\/json$/],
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
  openaq: ["overlay-air-quality", "api.openaq.org", /^\/v3\//],
  "ioc-sealevel": ["knowledge-tides-ioc", "www.ioc-sealevelmonitoring.org", /^\/service\.php$/],
  "wsv-pegelonline": [
    "knowledge-tides-pegelonline",
    "www.pegelonline.wsv.de",
    /^\/webservices\/rest-api\/v2\//,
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
  const rule = Object.hasOwn(readPaths, source) ? readPaths[source] : undefined;
  const path = url.pathname;
  if (rule) return rule[0] === id && rule[1] === url.hostname && rule[2].test(path);
  return sharedReads.some(
    ([owner, product, host, pattern]) =>
      owner === id && product === source && host === url.hostname && pattern.test(path),
  );
}

// Each row belongs to a specific consumer, even when two operations share an account.
const sharedReads: [string, string, string, RegExp][] = [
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

export function operationReceipt(id: string, source: string) {
  const feed = feedDefinition(source);
  if (feed) return feed;
  const rule = Object.hasOwn(readPaths, source) ? readPaths[source] : undefined;
  const rows = rule
    ? [[rule[0], source, rule[1], rule[2]] as const]
    : sharedReads.filter(([, product]) => product === source);
  if (rows.length)
    return rows
      .filter(([owner]) => owner === id)
      .map(([, , host, pattern]) => [host, pattern.source]);
  return undefined;
}

const accountFields = new Map<string, string[]>([
  ["flickr", ["apiKey"]],
  ["mapillary", ["accessToken"]],
  ["maptiler", ["apiKey"]],
  ["openaq", ["openAqApiKey"]],
  ["liteapi", ["liteApiKey"]],
  ["mangrove-signer", ["signerClientId", "signerRedirectUri"]],
  ["openweathermap", ["apiKey"]],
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
