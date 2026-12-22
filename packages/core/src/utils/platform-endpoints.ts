import type { PlatformEndpointId } from "@openmapx/extension-contracts";
import { isOsmQueryEngineCoolingDown, publicOverpassHost } from "../places/overpass/fallback";
import {
  getOsmQueryEngineState,
  osmQueryEngineState,
  seededOsmQueryEngines,
} from "./osm-query-state";

export { ENDPOINT_URL_TEMPLATE, isPlatformEndpointId } from "@openmapx/extension-contracts";
export { markOsmQueryEngineUnavailable, publicOverpassHost } from "../places/overpass/fallback";
export {
  getOsmQueryEngineState,
  parseOsmQueryEngineSeed,
  setOsmQueryEngineState,
} from "./osm-query-state";

/**
 * A platform backend that API-side clients query wherever the deployment
 * keeps it: its self-hosted service, an integration's own URL setting, an
 * operator's instance, or a public one.
 */
export interface PlatformEndpointDefinition {
  /** The built-in service that self-hosts it; null when none does. */
  serviceId: string | null;
  /** Ordered platform providers rather than a single required service. */
  capability?: string;
  /** The operator's URL for an instance elsewhere. */
  envVar: string;
  /** The public instance used when nothing else is set; null when there is none. */
  publicDefault: string | null;
  /** An API route an operator's URL may name, which is not part of the instance's base URL. */
  routeSuffix?: string;
}

export const PLATFORM_ENDPOINTS: Readonly<Record<PlatformEndpointId, PlatformEndpointDefinition>> =
  {
    overpass: {
      serviceId: "overpass",
      capability: "osm-query",
      envVar: "OVERPASS_URL",
      publicDefault: null,
      routeSuffix: "/api/interpreter",
    },
    nominatim: {
      serviceId: "nominatim",
      envVar: "NOMINATIM_URL",
      publicDefault: null,
    },
    photon: {
      serviceId: "photon",
      envVar: "PHOTON_URL",
      publicDefault: null,
    },
    // No public Pelias exists; without one the geocoder has no instance.
    pelias: { serviceId: "pelias", envVar: "PELIAS_URL", publicDefault: null },
    osrm: {
      serviceId: "osrm",
      envVar: "OSRM_URL",
      publicDefault: null,
    },
    valhalla: { serviceId: "valhalla", envVar: "VALHALLA_URL", publicDefault: null },
    // A self-hosted MOTIS. Hosted transit requires its own permission.
    motis: { serviceId: "motis", envVar: "MOTIS_URL", publicDefault: null },
    transitous: {
      serviceId: null,
      envVar: "TRANSITOUS_URL",
      publicDefault: "https://api.transitous.org",
    },
  };

export interface ResolvedPlatformEndpoint {
  /** The instance's base URL, without a trailing slash or API route. */
  url: string;
  /**
   * Where it came from: the self-hosted service, the integration's own URL
   * setting, the operator's environment, or the public default.
   */
  source: "service" | "setting" | "operator" | "default";
}

export interface PlatformEndpointInputs {
  /** The enabled self-hosted service's URL, as the integration resolved its requirement. */
  selfHostedUrl?: string | null;
  /** The integration's own URL setting for this endpoint (`endpointConfigKeys`). */
  configuredUrl?: unknown;
}

/** The built-in service that self-hosts `id`, or null when none does. */
export function platformEndpointServiceId(id: PlatformEndpointId): string | null {
  return PLATFORM_ENDPOINTS[id].serviceId;
}

/**
 * Whether the platform itself orders every enabled provider of `capability`
 * (the OSM query engine order in system settings). An integration that
 * requires such a capability has no binding to choose and no single provider
 * to resolve.
 */
export function isPlatformOrderedCapability(capability: string): boolean {
  return Object.values(PLATFORM_ENDPOINTS).some(
    (definition) => definition.capability === capability,
  );
}

/** URL.hostname is already lower-case. Strip DNS root dots in a single pass. */
export function providerHostname(url: URL | undefined | null) {
  const host = url?.hostname ?? "";
  let end = host.length;
  while (end && host.charCodeAt(end - 1) === 46) end--;
  return host.slice(0, end);
}

function matchesDomain(url: string, domains: readonly string[]): boolean {
  const host = providerHostname(URL.parse(url));
  return !!host && domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/** Classify the destination independently of the setting or service that named it. */
export function isDemoEngineUrl(url: string): boolean {
  return (
    !!publicOverpassHost(url) ||
    matchesDomain(url, [
      "nominatim.openstreetmap.org",
      "nominatim.osm.org",
      "komoot.io",
      "photon.komoot.de",
      "router.project-osrm.org",
      "routing.openstreetmap.de",
      "valhalla1.openstreetmap.de",
      "valhalla.openstreetmap.de",
      "valhalla.mapzen.com",
      "brouter.de",
    ])
  );
}

function validBaseUrl(url: string): boolean {
  const parsed = URL.parse(url);
  return (
    !!parsed &&
    ["https:", "http:"].includes(parsed.protocol) &&
    !parsed.hostname.includes("*") &&
    !parsed.username &&
    !parsed.password &&
    !/[?#\\]/.test(url) &&
    !isDemoEngineUrl(url)
  );
}

/** Changing even the API path invalidates an operator's declaration of control. */
export function isControlledEngineUrl(url: string, declaration: unknown): boolean {
  if (typeof declaration !== "string" || !validBaseUrl(url) || !validBaseUrl(declaration))
    return false;
  if (matchesDomain(url, ["overpass.ch", "stadiamaps.com", "maptiler.com", "transitous.org"]))
    return false;
  const normalized = (value: string) => {
    let href = new URL(value).href;
    while (href.endsWith("/")) href = href.slice(0, -1);
    return href;
  };
  return normalized(url) === normalized(declaration);
}

/**
 * The instance requests for `id` go to: the self-hosted service when it is
 * enabled, then the integration's own URL setting, then the operator's URL,
 * then the public default. Integration clients and health checks both resolve
 * through this, so a health check always probes the instance actually queried.
 * Null when none is set and there is no public default.
 */
export function resolvePlatformEndpoint(
  id: PlatformEndpointId,
  inputs: PlatformEndpointInputs = {},
  env: Record<string, string | undefined> = process.env,
): ResolvedPlatformEndpoint | null {
  const definition = PLATFORM_ENDPOINTS[id];
  const base = (url: string) => {
    let trimmed = url.trim();
    // A loop, not /\/+$/: that regex is quadratic on a long run of slashes.
    while (trimmed.endsWith("/")) trimmed = trimmed.slice(0, -1);
    const suffix = definition.routeSuffix;
    return suffix && trimmed.endsWith(suffix) ? trimmed.slice(0, -suffix.length) : trimmed;
  };
  const state = definition.capability ? getOsmQueryEngineState(env) : null;
  if (state) {
    const { engines } = state;
    const engine =
      engines.find((e) => !isOsmQueryEngineCoolingDown(e.serviceId, e.url)) ?? engines[0];
    if (engine) {
      if (!validBaseUrl(engine.url)) return null;
      return { url: base(engine.url), source: "service" };
    }
  }
  // Once the registry owns the engine list, an operator URL equal to a seed
  // engine's internal URL is the render-baked first engine (`selection.ts`),
  // stale after that engine is disabled in-process; the empty list stands
  // instead. Any other URL, an operator's own container included, is kept.
  const operatorUrl = env[definition.envVar];
  const staleInternalUrl =
    definition.capability !== undefined &&
    osmQueryEngineState !== null &&
    typeof operatorUrl === "string" &&
    seededOsmQueryEngines(env).some(({ url }) => base(operatorUrl) === url);
  const candidates: Array<[unknown, ResolvedPlatformEndpoint["source"]]> = [
    [definition.capability ? null : inputs.selfHostedUrl, "service"],
    [inputs.configuredUrl, "setting"],
    [staleInternalUrl ? null : operatorUrl, "operator"],
    [definition.publicDefault, "default"],
  ];
  for (const [value, source] of candidates) {
    if (typeof value !== "string" || !value.trim()) continue;
    const url = base(value);
    if (!validBaseUrl(url)) return null;
    if (
      id === "overpass" &&
      !isControlledEngineUrl(
        url,
        env.OVERPASS_CONTROLLED_ENDPOINT && base(env.OVERPASS_CONTROLLED_ENDPOINT),
      )
    )
      return null;
    return { url, source };
  }
  return null;
}
