import { createHmac, hkdfSync, randomBytes } from "node:crypto";

// Attribution IDs may describe local data as well as a service. A local
// credit never authorizes egress. Hosted products have separate decisions.
export const paidOperations = {
  "geocoding-photon": {
    source: "overpass-ch-geocoding",
    paths: ["/v1/geocode/api", "/v1/geocode/reverse"],
  },
  "routing-valhalla": { source: "overpass-ch-routing", paths: ["/v1/routing/route"] },
  "poi-overpass": { source: "overpass-ch-poi", paths: ["/v1/interpreter"] },
} as const;
export function paidOperation(id: string) {
  return Object.hasOwn(paidOperations, id)
    ? paidOperations[id as keyof typeof paidOperations]
    : undefined;
}

const unqualified = new Set([
  "met-norway",
  "open-meteo",
  "open-meteo-air-quality",
  "open-meteo-marine",
  "opensnowmap",
  "waymarked-trails",
  "komoot",
  "google-photos",
]);
const local = new Set([
  "osrm",
  "brouter",
  "otp",
  "motis-rt",
  "geors",
  "motis",
  "nominatim",
  "tachyon",
  "photon",
  "overpass",
  "overpass-kumi",
  "pelias",
  "valhalla",
  "osm",
  "openstreetmap",
]);
// Their credits describe local indexes, packaged assets or a separately
// configured backup destination. They cannot authorize a provider request.
const localConsumers = new Set([
  "backup-target-s3",
  "search-notable-places",
  "poi-overture",
  "knowledge-overture",
  "overlay-ambient-places",
  "overlay-sun-time",
]);
const links = new Set(["ride-deeplink", "flights", "food-delivery", "hotels"]);
// Routes that answer from packaged data, or from a catalogue this server holds
// and the files that catalogue names by their hash. Browsers may keep these for
// as long as the route says: coverage stops listing a withdrawn catalogue
// within minutes, and its models are never requested again. An answer that
// depends on a live provider must not outlive that provider's approval, so
// every other integration route stays out of browser caches. The service
// worker's own allowlist, `PUBLIC_CACHEABLE_API_PATH_TEMPLATES`, needs the same
// review. An answer whose address shows what someone viewed, such as a landmark
// cell or model, must also be requested with `cache: "no-store"`, so that only
// the worker keeps it and the recent-map-data setting decides.
const browserCacheable = new Set([
  "landmark-models /coverage",
  "landmark-models /cells/:x/:y",
  "landmark-models /models/:provider/:sha256.glb",
  "overlay-sun-time /timezones",
]);
type Source = { sourceId: string; commercialUse?: string; endUserExposure?: string; url?: string };
type Owner = { id: string; config?: Record<string, unknown>; hostedTransitousAllowed?: boolean };
export type ProviderSelection = { localOnly: boolean; approved: Set<string> };
type Policy = { allowGreyArea: boolean; allowNonCommercial: boolean };

export function localOrLink(owner: Owner, source: Source) {
  return (
    localConsumers.has(owner.id) ||
    (owner.id === "poi-search" && source.sourceId === "name-suggestion-index") ||
    source.endUserExposure === "build-time" ||
    local.has(source.sourceId) ||
    (links.has(owner.id) && source.endUserExposure === "direct")
  );
}

export function browserMayCache(owner: { id: string; isBuiltIn?: boolean }, routePath: string) {
  return owner.isBuiltIn === true && browserCacheable.has(`${owner.id} ${routePath}`);
}

// The receipt is deployment-specific and only meaningful for this product,
// its current licence declarations and its current account and configuration.
// Changing the rule version deliberately requires a fresh review.
const secret = process.env.BETTER_AUTH_SECRET || randomBytes(32);

// Derive two independent identifiers from the provider-issued API key with
// a deployment-specific salt. Only the first half can authorize the account.
// The second partitions public tile revisions without exposing the receipt.
export function satelliteIdentity(apiKey: string) {
  const ids = Buffer.from(hkdfSync("sha256", apiKey, secret, "openmapx/maptiler-satellite/v1", 32));
  return {
    approval: `maptiler-satellite.v1-${ids.toString("hex", 0, 16)}`,
    tileId: ids.toString("hex", 16),
  } as const;
}

export function approvalCode(id: string, facts: unknown) {
  const receipt = createHmac("sha256", secret)
    .update(
      JSON.stringify(["hosted-v1", id, facts], (_key, value) =>
        value && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
          : value,
      ),
    )
    .digest("hex")
    .slice(0, 32);
  return `${id}.v1-${receipt}`;
}

/** A proxy grant cannot authorize general requests to the publisher. */
export function cameraApprovalId(source: string) {
  return `camera.${source}`;
}

export function sourceDecision(
  owner: Owner,
  source: Source,
  policy: Policy,
  selection: ProviderSelection,
  approvalId = source.sourceId,
) {
  const id = source.sourceId;
  const config = owner.config ?? {};
  if (unqualified.has(id)) return "unqualified";
  if ((source.commercialUse === "no" || id === "transitous") && !policy.allowNonCommercial)
    return "nonCommercial";
  if (source.commercialUse === "unknown" && !policy.allowGreyArea) return "unclear";
  if (localOrLink(owner, source)) return "local";
  if (id === "transitous" && owner.hostedTransitousAllowed !== true) return "contact";
  if (
    id.startsWith("overpass-ch-") &&
    (paidOperation(owner.id)?.source !== id ||
      config.overpassChPlan !== "paid-approved" ||
      !config.overpassChKey ||
      !config.overpassChMode ||
      config.overpassChMode === "off")
  )
    return "account";
  if (id === "maptiler" && config.proxyAgreement !== true) return "agreement";
  // A permissive data licence does not authorize an external request. The
  // transport requires a named recipient even for public-domain data. Do
  // not hide local copies that carry the same attribution.
  if (
    source.commercialUse === "yes" &&
    ![
      "mangrove",
      "bright-sky",
      "openweathermap",
      "tomtom",
      "nasa-gibs",
      "panoramax",
      "wikimedia",
    ].includes(id)
  )
    return "data";
  if (selection.localOnly) return "localOnly";
  if (!selection.approved.has(approvalId)) return "approval";
  return "permitted";
}

export function deniedByPolicy(reason: ReturnType<typeof sourceDecision>) {
  return reason !== "local" && reason !== "permitted" && reason !== "data";
}
