import { parsePrivacyNotice } from "@openmapx/core/legal";
import type { PublicLegalConfig } from "@openmapx/core/server-api";
import {
  getOsmQueryEngineState,
  isControlledEngineUrl,
  resolvePlatformEndpoint,
} from "@openmapx/core/utils/platform-endpoints";
import {
  type EngineIntegration,
  endpointKeys,
  engineUrlError,
  resolveEngine,
} from "../utils/engine-endpoints";
import { hasOwnedService } from "../utils/integration-http-policy";
import { hostedSourceAllowed, providerActive, remoteQueryRecipient } from "./provider-access";
import { localOrLink } from "./provider-policy";

interface Owner extends EngineIntegration {
  enabled: boolean;
  strings?: Record<string, Record<string, unknown>>;
  manifest: EngineIntegration["manifest"] & {
    dataSources?: readonly { sourceId: string; endUserExposure?: string }[];
  };
  resolvedServices?: Record<string, { enabled: boolean; url: string }>;
  disclosures?: readonly { type: string; localActive?: boolean }[];
}

/** Local search can still leave this machine. Only publish the presence of
 * the separate model, never its address, credential or configuration. */
function hasSeparateLocalAi(owner: Owner): boolean {
  if (
    !owner.isBuiltIn ||
    owner.id !== "search-nlp" ||
    !owner.disclosures?.some((d) => d.type === "ai-search" && d.localActive)
  )
    return false;
  const { providers, compatibleApiKey } = owner.config;
  return (
    Array.isArray(providers) &&
    providers.some((p) => {
      if (typeof p?.baseURL !== "string" || !p.baseURL.trim()) return false;
      return (
        p.type === "ollama" ||
        (p.type === "openai-compatible" &&
          p.local === true &&
          (p.credential === "none" || !!compatibleApiKey))
      );
    })
  );
}

// Name software only. An operator-controlled base URL, path or hostname is private
// configuration and does not establish a recipient company or country.
const engineNames = new Map([
  ["photon", "Photon"],
  ["nominatim", "Nominatim"],
  ["pelias", "Pelias"],
  ["osrm", "OSRM"],
  ["valhalla", "Valhalla"],
  ["brouter", "BRouter"],
  ["otp", "OpenTripPlanner"],
]);

// Reviewed acquisitions with fixed parameters, credits for an upstream's own
// suppliers, and products with no outbound operation. Do not infer this from
// personalData=false or server-only: a proxy can still send a route or query.
const independentOfUser = new Set([
  "uk-air-current-site-levels",
  "nextbike",
  "db-bike",
  "gbfs",
  "de-stadtteilauto",
  "de-nw-bielefeld",
  "de-nw-wuppertal",
  "be-coopstroom",
  "be-degage",
  "felyx",
  "de-nw-mobidrom-scooter",
  "ourairports",
  "timezone-boundary-builder",
  "db-ris-maps",
  "delfi-siri-et-rhein-ruhr",
  "entur-live-situations",
  "entur-geocoder-nsr",
  "entur-geocoder-osm",
  "entur-geocoder-kartverket-addresses",
  "entur-geocoder-kartverket-place-names",
  "entur-geocoder-custom-poi",
  "osm-street-detail",
  "emodnet-physics",
  "gofs-registry",
  "jsdelivr",
  "github",
  "mobilitydatabase",
  "stadia-maps",
  "yango",
  "karhoo",
  "open-meteo-marine-mfwam",
  "open-meteo-marine-smoc",
  "opentransportdata-ch-ojp-geometry-osm",
  "opentransportdata-ch-gtfs-static",
  "opentransportdata-ch-gtfs-sa",
  "opentransportdata-ch-gtfs-rt",
  "opentransportdata-ch-siri-sx",
  "opentransportdata-ch-occupancy-forecast",
  "opentransportdata-ch-go-realtime",
  "opentransportdata-ch-go-siri-sx",
  "opentransportdata-ch-master-data",
]);

// Credentials that are necessary for the actual operation (not merely a
// health check). Never expose a configuration object or credential value.
const required = new Map<string, string[]>([
  ["db-ris-stations", ["clientId", "apiKey"]],
  ["db-ris-routing", ["clientId", "apiKey"]],
  ["openweathermap", ["apiKey"]],
  ["flickr", ["apiKey"]],
  ["mapillary", ["accessToken"]],
  ["maptiler", ["apiKey"]],
  ["openaq", ["openAqApiKey"]],
  ["liteapi", ["liteApiKey"]],
  ["mangrove-signer", ["signerClientId", "signerRedirectUri"]],
  ["ca-taxi-montreal", ["caTaxiMontrealApiKey"]],
  ["digitransit", ["digitransitApiKey"]],
  ["mbta", ["apiKey"]],
  ["tfl", ["apiKey"]],
  ["transitland", ["apiKey"]],
]);

function configured(owner: Owner, sourceId: string) {
  if (sourceId === "tomtom") return !!process.env.TOMTOM_TRAFFIC_KEY;
  if (sourceId === "maptiler" && process.env.MAPTILER_API_KEY?.trim()) return true;
  if (owner.id === "ride-gofs") {
    const feeds = Array.isArray(owner.config.feeds) ? owner.config.feeds : [];
    if (sourceId === "gofs") return owner.config.useUpstreamCatalog !== false || feeds.length > 0;
    if (sourceId.startsWith("gofs-custom-")) {
      const slot = Number(sourceId.slice(-1));
      return (
        !!owner.config[`gofsCustom${slot}ApiKey`] &&
        feeds.some((feed) => feed?.credentialSlot === slot)
      );
    }
  }
  const keys =
    owner.id === "overlay-weather" && sourceId === "openweathermap"
      ? ["owmApiKey"]
      : owner.id === "transit-opentransportdata-ch"
        ? ["apiKey"]
        : (required.get(sourceId) ?? []);
  return keys.every((key) => typeof owner.config[key] === "string" && owner.config[key].trim());
}

type Snapshot = NonNullable<PublicLegalConfig["runtime"]>;

export function privacyRecipients(
  owners: readonly Owner[],
  { externalElevation = false } = {},
): Pick<
  Snapshot,
  | "recipients"
  | "disabledNotices"
  | "controlledEngines"
  | "separateLocalAi"
  | "remoteQueryIntegrations"
> {
  const recipients: Snapshot["recipients"] = [];
  const disabledNotices: Snapshot["disabledNotices"] = [];
  const controlledEngines = new Set<string>();
  const remoteQueryIntegrations: string[] = [];
  let separateLocalAi = false;
  // Elevation and OSM queries have their own endpoint selections, independent
  // of routing and place search integrations. Managed services take priority.
  if (externalElevation) controlledEngines.add("Valhalla");
  const osm = getOsmQueryEngineState();
  if (osm.selectionVerified && osm.dispatch && !osm.engines.length) {
    const engine = resolvePlatformEndpoint("overpass");
    if (engine?.source === "operator" && !engineUrlError(engine.url))
      controlledEngines.add("Overpass");
  }
  for (const owner of owners) {
    if (!owner.enabled) {
      // Disabled features can leave retained data. Only project validated
      // public copy, never the rest of a disabled extension's registry entry.
      const strings = Object.fromEntries(
        Object.entries(owner.strings ?? {}).flatMap(([lang, catalog]) => {
          const privacyNotice = parsePrivacyNotice(catalog.privacyNotice);
          return privacyNotice ? [[lang, { privacyNotice: { ...privacyNotice } }]] : [];
        }),
      );
      if (Object.keys(strings).length) disabledNotices.push({ id: owner.id, strings });
      continue;
    }
    if (hasSeparateLocalAi(owner)) separateLocalAi = true;
    if (owner.isBuiltIn && owner.config.controlledEndpoint) {
      for (const key of endpointKeys(owner).keys()) {
        const name = engineNames.get(key);
        if (!name) continue;
        const engine = resolveEngine(owner, key);
        if (
          engine &&
          (engine.source === "setting" || engine.source === "operator") &&
          isControlledEngineUrl(engine.url, owner.config.controlledEndpoint) &&
          !engineUrlError(engine.url)
        ) {
          controlledEngines.add(name);
        }
      }
    }
    // A runtime catalogue describes suppliers. Its query recipient is the
    // approved extension server. Static grants identify a single declared source.
    const remote = owner.isBuiltIn ? undefined : remoteQueryRecipient(owner);
    if (remote && !remote.sourceId) remoteQueryIntegrations.push(owner.id);
    const active = providerActive(owner.id);
    const sources = (owner.manifest.dataSources ?? [])
      .filter((source) => {
        const id = source.sourceId;
        const exposure = source.endUserExposure;
        if (exposure === "build-time") return false;
        // An installed extension runs in the browser too. Server transport
        // restrictions, including local-only mode, cannot rule out these requests.
        if (!owner.isBuiltIn && (exposure === "direct" || exposure === "mixed")) return true;
        // An extension can forward queries through its own service. Only
        // the first hop is subject to this host's transport policy.
        if (!owner.isBuiltIn && exposure === "proxied" && hasOwnedService(owner)) return true;
        if (!owner.isBuiltIn) return remote?.sourceId === id;
        if (!active || !hostedSourceAllowed(id, true)) return false;
        return !localOrLink(owner, source) && !independentOfUser.has(id) && configured(owner, id);
      })
      .map((s) => s.sourceId);
    if (sources.length) recipients.push({ id: owner.id, sources });
  }
  return {
    recipients,
    disabledNotices,
    ...(controlledEngines.size ? { controlledEngines: [...controlledEngines].sort() } : {}),
    ...(separateLocalAi ? { separateLocalAi } : {}),
    ...(remoteQueryIntegrations.length ? { remoteQueryIntegrations } : {}),
  };
}
