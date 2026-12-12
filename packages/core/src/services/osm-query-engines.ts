import { PUBLIC_OVERPASS_URLS } from "../places/overpass/public";
import {
  type OsmQueryEngineState,
  orderOsmQueryEngines,
  parseOsmQueryEngineSeed,
} from "../utils/osm-query-state";
import { serviceNetworkAlias } from "./core-service-ids";
import { getProvidedCapabilityNames, type LoadedService } from "./types";

export { orderOsmQueryEngines } from "../utils/osm-query-state";

interface OsmQuerySettings {
  osmQueryPrimaryEngine?: string;
  osmQueryAllowPublicOverpass?: boolean;
}

/** Deployment overrides use the same values and defaults as the map settings. */
export function resolveOsmQuerySettings(
  saved: OsmQuerySettings,
  env: Record<string, string | undefined>,
) {
  const primary = env.OSM_QUERY_PRIMARY_ENGINE?.trim() || saved.osmQueryPrimaryEngine || "auto";
  if (!["auto", "regol-server", "overpass"].includes(primary))
    throw new Error("OSM_QUERY_PRIMARY_ENGINE must be auto, regol-server or overpass");
  const permission = env.OSM_QUERY_ALLOW_PUBLIC_OVERPASS?.trim();
  if (permission && !["true", "false", "1", "0"].includes(permission))
    throw new Error("OSM_QUERY_ALLOW_PUBLIC_OVERPASS must be true, false, 1 or 0");
  return {
    osmQueryPrimaryEngine: primary,
    osmQueryAllowPublicOverpass: permission
      ? permission === "true" || permission === "1"
      : (saved.osmQueryAllowPublicOverpass ?? true),
  };
}

/** A service grant can reach built-ins only, even when the API uses community engines. */
export function extensionOsmQueryEngines(services: readonly LoadedService[], primary = "auto") {
  const targets = services.filter(
    (service) =>
      service.isBuiltIn &&
      service.enabled &&
      (service.manifest.id === "overpass" || service.manifest.id === "regol-server"),
  );
  return osmQueryEngineStateFor(
    targets,
    new Set(targets.map((service) => service.manifest.id)),
    { primaryEngine: primary, allowPublicOverpass: false, selectionVerified: true },
    [],
  ).engines;
}

/** The grant owns the same environment fields in Compose and the configuration view. */
export function extensionOsmQueryGrant(
  service: LoadedService,
  services: readonly LoadedService[],
  settings: OsmQuerySettings,
) {
  if (
    service.isBuiltIn ||
    !service.manifest.requests?.platformServices?.includes("overpass") ||
    !service.extension?.approvedGrants.includes("platform-service:overpass")
  )
    return undefined;
  const engines = extensionOsmQueryEngines(services, settings.osmQueryPrimaryEngine);
  const urls = engines.map(({ url }) => url);
  if (settings.osmQueryAllowPublicOverpass ?? true) urls.push(...PUBLIC_OVERPASS_URLS);
  // An empty value would activate public defaults in existing images.
  const first = urls[0] ?? "http://127.0.0.1:1";
  return {
    engines,
    environment: {
      OPENMAPX_OSM_QUERY_ENGINE: engines[0]?.serviceId ?? "none",
      OVERPASS_URL: first,
      OVERPASS_URLS: urls.join(",") || first,
    },
  };
}

/** Eligibility only: selection is supplied explicitly by each caller. */
export function isOsmQueryEngineCandidate(service: LoadedService): boolean {
  return (
    getProvidedCapabilityNames(service.manifest.provides).includes("osm-query") &&
    (service.isBuiltIn ||
      service.extension?.approvedGrants.includes("reachable-by-platform") === true) &&
    service.manifest.container.networkMode !== "host" &&
    service.manifest.container.expose?.[0] !== undefined
  );
}

export function osmQueryEngineStateFor(
  services: readonly LoadedService[],
  appliedIds: ReadonlySet<string>,
  options: { primaryEngine: string; allowPublicOverpass: boolean; selectionVerified: boolean },
  envOrSeed:
    | Record<string, string | undefined>
    | ReturnType<typeof parseOsmQueryEngineSeed> = process.env,
): OsmQueryEngineState {
  const loaded = new Map(services.map((service) => [service.manifest.id, service]));
  const seedEntries = Array.isArray(envOrSeed) ? envOrSeed : parseOsmQueryEngineSeed(envOrSeed);
  const seed = new Map(seedEntries.map((entry) => [entry.serviceId, entry.port]));
  const ports = new Map<string, number>();
  for (const id of appliedIds) {
    const service = loaded.get(id);
    // A known ineligible provider may never regain eligibility through the seed.
    const port = service
      ? isOsmQueryEngineCandidate(service)
        ? service.manifest.container.expose?.[0]
        : undefined
      : seed.get(id);
    if (port !== undefined) ports.set(id, port);
  }
  return {
    engines: orderOsmQueryEngines([...ports.keys()], options.primaryEngine).map((serviceId) => ({
      serviceId,
      url: `http://${serviceNetworkAlias(serviceId)}:${ports.get(serviceId)}`,
    })),
    selectionVerified: options.selectionVerified,
    allowPublicOverpass: options.allowPublicOverpass,
  };
}
