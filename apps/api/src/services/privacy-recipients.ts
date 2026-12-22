import { parsePrivacyNotice } from "@openmapx/core/legal";
import type { PublicLegalConfig } from "@openmapx/core/server-api";
import { hostedSourceAllowed, providerActive } from "./provider-access";
import { localOrLink } from "./provider-policy";

interface Owner {
  id: string;
  enabled: boolean;
  isBuiltIn: boolean;
  config: Record<string, unknown>;
  strings?: Record<string, Record<string, unknown>>;
  manifest: { dataSources?: readonly { sourceId: string; endUserExposure?: string }[] };
}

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
  // Without an endpoint this is either an operator-run service or inactive.
  ["otp", ["endpoint"]],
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
): Pick<Snapshot, "recipients" | "disabledNotices"> {
  const recipients: Snapshot["recipients"] = [];
  const disabledNotices: Snapshot["disabledNotices"] = [];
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
    if (!providerActive(owner.id)) continue;
    const sources = (owner.manifest.dataSources ?? [])
      .filter((source) => {
        const id = source.sourceId;
        if (source.endUserExposure === "build-time" || !hostedSourceAllowed(id, true)) return false;
        if (!owner.isBuiltIn) return true;
        return !localOrLink(owner, source) && !independentOfUser.has(id) && configured(owner, id);
      })
      .map((s) => s.sourceId);
    if (sources.length) recipients.push({ id: owner.id, sources });
  }
  return { recipients, disabledNotices };
}
