import {
  type OsmQueryEngineState,
  orderOsmQueryEngines,
  parseOsmQueryEngineSeed,
} from "../utils/osm-query-state";
import { serviceNetworkAlias } from "./core-service-ids";
import { getProvidedCapabilityNames, type LoadedService } from "./types";

export { orderOsmQueryEngines } from "../utils/osm-query-state";

/** The Overpass service grant reaches one built-in, independent of API fallback or cooldown. */
export function extensionOsmQueryEngine(services: readonly LoadedService[], primary = "auto") {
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
  ).engines[0];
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
