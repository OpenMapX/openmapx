import type { CoveragePolygon } from "../coverage/regions";
import type { ActiveCoverage, ServingGeneration } from "../services/active-coverage";
import { serviceNetworkAlias } from "../services/core-service-ids";

export const OSM_QUERY_ENGINES_ENV = "OPENMAPX_OSM_QUERY_ENGINES";
type OsmQueryEngine = {
  serviceId: string;
  url: string;
  /**
   * The region boundaries the engine's data covers, such as its OSM
   * extract's. Absent when unknown: the engine is then asked about every area.
   */
  coverage?: readonly CoveragePolygon[];
};
export type OsmQueryEngineState = {
  engines: OsmQueryEngine[];
  /** Staged inputs for inventory display only. Never authorize a request. */
  extractCoverage?: readonly CoveragePolygon[];
  motisCoverage?: readonly CoveragePolygon[];
  /** A render-time seed alone cannot establish that no other engine is enabled. */
  selectionVerified: boolean;
  /** A legacy permission can no longer authorize public mirrors. */
  allowPublicOverpass: boolean;
  /** Pinned HTTP transport supplied by the API for resolved services. */
  dispatch?: (
    url: string,
    init: RequestInit & { signal: AbortSignal },
    managed: boolean,
  ) => Promise<Response>;
  coverageExpiresAt?: number;
  observeCoverage?: (
    serviceId: string,
    endpoint: string,
    signal: AbortSignal,
  ) => Promise<ActiveCoverage>;
  confirmServingGeneration?: (
    serviceId: string,
    expected: ServingGeneration,
    signal: AbortSignal,
  ) => Promise<boolean>;
  policyRevision?: () => string;
  confirmPolicy?: (revision: string) => Promise<boolean>;
};
export let osmQueryEngineState: OsmQueryEngineState | null = null;

/** Client-safe ordering, also used by the registry and Compose renderer. */
export function orderOsmQueryEngineIds(ids: string[], primary: string): string[] {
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

export function osmQueryEnginesFromPorts(
  ports: ReadonlyMap<string, number>,
  primary = "auto",
): OsmQueryEngine[] {
  return orderOsmQueryEngineIds([...ports.keys()], primary).map((serviceId) => ({
    serviceId,
    url: `http://${serviceNetworkAlias(serviceId)}:${ports.get(serviceId)}`,
  }));
}

function seedPorts(env: Record<string, string | undefined>) {
  const entries = new Map<string, number>();
  for (const token of (env[OSM_QUERY_ENGINES_ENV] ?? "").split(",")) {
    const match = /^([a-z0-9]+(?:-[a-z0-9]+)*):(\d+)$/.exec(token.trim());
    if (!match) continue;
    const serviceId = match[1];
    const port = Number(match[2]);
    if (serviceId && serviceId.length <= 48 && Number.isInteger(port) && port > 0 && port <= 65535)
      entries.set(serviceId, port);
  }
  return entries;
}

export function parseOsmQueryEngineSeed(env: Record<string, string | undefined>) {
  return [...seedPorts(env)].map(([serviceId, port]) => ({ serviceId, port }));
}

export function seededOsmQueryEngines(env: Record<string, string | undefined>) {
  return osmQueryEnginesFromPorts(seedPorts(env));
}

/** Null restores the render-baked seed used before the API registry is ready. */
export function setOsmQueryEngineState(state: OsmQueryEngineState | null): void {
  osmQueryEngineState = state;
}
export function getOsmQueryEngineState(
  env: Record<string, string | undefined> = process.env,
): OsmQueryEngineState {
  if (osmQueryEngineState) return osmQueryEngineState;

  return {
    // Standalone clients have no applied selection. A rendered API always
    // receives a seed, even when it was empty at render time.
    selectionVerified: env[OSM_QUERY_ENGINES_ENV] === undefined,
    engines: seededOsmQueryEngines(env),
    allowPublicOverpass: false,
  };
}

export * from "../services/active-coverage";
