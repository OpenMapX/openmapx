import { isOsmQueryEngineCoolingDown, publicOverpassHost } from "../places/overpass/fallback";

export {
  isOsmQueryEngineCoolingDown,
  markOsmQueryEngineUnavailable,
  publicOverpassHost,
} from "../places/overpass/fallback";

import type { PlatformEndpointId } from "@openmapx/extension-contracts";
import { serviceNetworkAlias } from "../services/core-service-ids";

export { ENDPOINT_URL_TEMPLATE, isPlatformEndpointId } from "@openmapx/extension-contracts";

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
      publicDefault: "https://overpass-api.de",
      routeSuffix: "/api/interpreter",
    },
    nominatim: {
      serviceId: "nominatim",
      envVar: "NOMINATIM_URL",
      publicDefault: "https://nominatim.openstreetmap.org",
    },
    photon: {
      serviceId: "photon",
      envVar: "PHOTON_URL",
      publicDefault: "https://photon.komoot.io",
    },
    // No public Pelias exists; without one the geocoder has no instance.
    pelias: { serviceId: "pelias", envVar: "PELIAS_URL", publicDefault: null },
    osrm: {
      serviceId: "osrm",
      envVar: "OSRM_URL",
      publicDefault: "https://router.project-osrm.org",
    },
    // Stadia Maps serves a Valhalla-compatible API and needs an API key.
    valhalla: {
      serviceId: "valhalla",
      envVar: "VALHALLA_URL",
      publicDefault: "https://api.stadiamaps.com",
    },
    // A self-hosted MOTIS. Without one, MOTIS integrations use Transitous.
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
      if (!state.allowPublicOverpass && publicOverpassHost(engine.url)) return null;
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
    parseOsmQueryEngineSeed(env).some(
      ({ serviceId, port }) =>
        base(operatorUrl) === `http://${serviceNetworkAlias(serviceId)}:${port}`,
    );
  const candidates: Array<[unknown, ResolvedPlatformEndpoint["source"]]> = [
    [definition.capability ? null : inputs.selfHostedUrl, "service"],
    [inputs.configuredUrl, "setting"],
    [staleInternalUrl ? null : operatorUrl, "operator"],
    [definition.publicDefault, "default"],
  ];
  for (const [value, source] of candidates) {
    if (typeof value !== "string" || !value.trim()) continue;
    const url = base(value);
    if (state && !state.allowPublicOverpass && publicOverpassHost(url)) return null;
    return { url, source };
  }
  return null;
}

export const OSM_QUERY_ENGINES_ENV = "OPENMAPX_OSM_QUERY_ENGINES";
export type OsmQueryEngine = { serviceId: string; url: string };
export type OsmQueryEngineState = {
  engines: OsmQueryEngine[];
  /** A render-time seed alone cannot establish that no other engine is enabled. */
  selectionVerified: boolean;
  allowPublicOverpass: boolean;
};
let osmQueryEngineState: OsmQueryEngineState | null = null;

/** Client-safe ordering, also used by the registry and Compose renderer. */
export function orderOsmQueryEngines(ids: string[], primary: string): string[] {
  const rank = (id: string) =>
    id === primary && primary !== "auto"
      ? 0
      : id === "regol-server"
        ? 1
        : id === "overpass"
          ? 2
          : 3;
  return [...new Set(ids)].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
}

export function parseOsmQueryEngineSeed(
  env: Record<string, string | undefined>,
): Array<{ serviceId: string; port: number }> {
  const entries = new Map<string, number>();
  for (const token of (env[OSM_QUERY_ENGINES_ENV] ?? "").split(",")) {
    const match = /^([a-z0-9]+(?:-[a-z0-9]+)*):(\d+)$/.exec(token.trim());
    if (!match) continue;
    const serviceId = match[1];
    const port = Number(match[2]);
    if (serviceId && serviceId.length <= 48 && Number.isInteger(port) && port > 0 && port <= 65535)
      entries.set(serviceId, port);
  }
  return [...entries].map(([serviceId, port]) => ({ serviceId, port }));
}

/** Null restores the render-baked seed used before the API registry is ready. */
export function setOsmQueryEngineState(state: OsmQueryEngineState | null): void {
  osmQueryEngineState = state;
}
export function getOsmQueryEngineState(
  env: Record<string, string | undefined> = process.env,
): OsmQueryEngineState {
  if (osmQueryEngineState) return osmQueryEngineState;
  const permission = env.OSM_QUERY_ALLOW_PUBLIC_OVERPASS?.trim();
  const ports = new Map(parseOsmQueryEngineSeed(env).map((e) => [e.serviceId, e.port]));
  return {
    // Standalone clients have no applied selection. A rendered API always
    // receives a seed, even when it was empty at render time.
    selectionVerified: env[OSM_QUERY_ENGINES_ENV] === undefined,
    engines: orderOsmQueryEngines([...ports.keys()], "auto").map((serviceId) => ({
      serviceId,
      url: `http://${serviceNetworkAlias(serviceId)}:${ports.get(serviceId)}`,
    })),
    allowPublicOverpass: !permission || permission === "true" || permission === "1",
  };
}
