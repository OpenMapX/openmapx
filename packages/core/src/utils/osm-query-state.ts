// HTTP clients need the live permission without importing unrelated provider URLs.
import { PublicOverpassDisabledError, PublicOverpassRedirectError } from "../http/safe-fetch-error";
import { publicOverpassHost } from "../places/overpass/fallback";
import { serviceNetworkAlias } from "../services/core-service-ids";

export const OSM_QUERY_ENGINES_ENV = "OPENMAPX_OSM_QUERY_ENGINES";
export type OsmQueryEngine = { serviceId: string; url: string };
export type OsmQueryEngineState = {
  engines: OsmQueryEngine[];
  /** A render-time seed alone cannot establish that no other engine is enabled. */
  selectionVerified: boolean;
  allowPublicOverpass: boolean;
};
export let osmQueryEngineState: OsmQueryEngineState | null = null;

// Only the API reads the saved setting. A seed or environment variable in
// another process (including a worker) must never be enough to grant access.
let publicOverpassPolicy: "deny" | "api" = "deny";
export function enablePublicOverpassPolicy(): void {
  publicOverpassPolicy = "api";
}

/** Read the live permission only for a public Overpass destination. */
export function assertPublicOverpassAllowed(url: string): void {
  if (publicOverpassHost(url) && !getOsmQueryEngineState().allowPublicOverpass)
    throw new PublicOverpassDisabledError();
}

/** Permission applies to direct requests only, never to either end of a redirect. */
export function assertOverpassRedirectAllowed(from: string, to: string): void {
  if (publicOverpassHost(from) || publicOverpassHost(to)) {
    assertPublicOverpassAllowed(to);
    throw new PublicOverpassRedirectError();
  }
}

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
  osmQueryEngineState =
    state && publicOverpassPolicy === "deny" ? { ...state, allowPublicOverpass: false } : state;
}
export function getOsmQueryEngineState(
  env: Record<string, string | undefined> = process.env,
): OsmQueryEngineState {
  if (osmQueryEngineState) return osmQueryEngineState;
  const ports = new Map(parseOsmQueryEngineSeed(env).map((e) => [e.serviceId, e.port]));
  return {
    // Standalone clients have no applied selection. A rendered API always
    // receives a seed, even when it was empty at render time.
    selectionVerified: env[OSM_QUERY_ENGINES_ENV] === undefined,
    engines: orderOsmQueryEngines([...ports.keys()], "auto").map((serviceId) => ({
      serviceId,
      url: `http://${serviceNetworkAlias(serviceId)}:${ports.get(serviceId)}`,
    })),
    allowPublicOverpass: false,
  };
}
