import type { RequestFacts } from "../utils/integration-http-transport";

import type { RemoteBinding } from "./remote-service-binding";
export interface ProviderSnapshot {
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
  return !!rule && rule[0] === id && rule[1] === url.hostname && rule[2].test(url.pathname);
}
