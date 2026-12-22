import { bicycleOptions, type LngLat, parseEngineJson, type RoutingOptions } from "@openmapx/core";
import type { IntegrationContext, RoutingProvider } from "@openmapx/integration-framework";
import { ProviderDeclinedError } from "@openmapx/integration-framework/provider-execution";
import { mapBrouterRoute } from "./mapper.js";

/**
 * The reasons BRouter (pinned 1.7.10) gives, as a plain-text HTTP 400, when the
 * trip has no route: a waypoint not near any way the profile may use, an end
 * cut off from the rest of the network, or a search that found no track. Any
 * other 400 (a missing segment file, the watchdog stopping a slow search) is a
 * failure to answer, and so is every other status.
 */
const NO_ROUTE_REASONS = [
  /^(?:start|target) island detected for section \d+$/u,
  /^\S+-position not mapped in existing datafile$/u,
  /^no track found(?: at pass=\d+)?$/u,
];
const GEOJSON_TYPES = ["application/vnd.geo+json", "application/geo+json", "application/json"];
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

/** Thrown for an answer that says the trip has no route. */
class BrouterNoRouteError extends Error {}

function isNoRouteAnswer(status: number, body: string): boolean {
  const reason = body.trim();
  return status === 400 && NO_ROUTE_REASONS.some((pattern) => pattern.test(reason));
}

/** Profile globals belong to the checksum-pinned 1.7.10 distribution. */
function brouterParameters(
  waypoints: LngLat[],
  options: RoutingOptions,
): Record<string, string | number> {
  const bike = bicycleOptions("cycling", options),
    kind = bike.bikeProfile;
  // These pinned profiles expose power, not an equivalent cruising-speed model,
  // and have no common soft surface control. Let the next engine honor the choice.
  if (bike.bikePreferSmoothSurfaces || bike.bikeSpeedKmh !== undefined)
    throw new ProviderDeclinedError(
      "unsupported",
      "BRouter cannot honor this explicit cycling preference",
    );
  if (kind === "gravel" && options.avoidFerries)
    throw new ProviderDeclinedError("unsupported", "BRouter gravel profile cannot avoid ferries");
  if (kind === "gravel" && bike.bikeHillPreference === "strongly-avoid")
    throw new ProviderDeclinedError(
      "unsupported",
      "BRouter gravel profile cannot strongly avoid hills",
    );
  const profile =
    kind === "road"
      ? bike.bikePreferQuietRoads
        ? "fastbike-verylowtraffic"
        : "fastbike"
      : kind === "mountain"
        ? "mtb"
        : kind === "gravel"
          ? "gravel"
          : "trekking";
  const params: Record<string, string | number> = {
    lonlats: waypoints.map((p) => p.join(",")).join("|"),
    profile,
    format: "geojson",
    timode: 2,
  };
  if (options.avoidFerries) params["profile:allow_ferries"] = 0;
  if (bike.bikePreferQuietRoads) {
    if (kind === "gravel") params["profile:consider_traffic_estimate"] = 1;
    else if (kind === "mountain") params["profile:avoid_unsafe"] = 1;
    else if (kind !== "road") params["profile:consider_traffic"] = 1;
  }
  if (bike.bikeHillPreference !== "default") {
    const strong = bike.bikeHillPreference === "strongly-avoid";
    if (kind === "mountain") params["profile:hills"] = strong ? 2 : 1;
    else {
      params["profile:consider_elevation"] = 1;
      params["profile:uphillcost"] = strong ? 160 : 80;
      params["profile:uphillcutoff"] = strong ? 1 : 3;
      // Gravel assigns its costs in way context; use its exposed switches.
      if (kind === "gravel") {
        delete params["profile:uphillcost"];
        delete params["profile:uphillcutoff"];
        params["profile:consider_elevation"] = 1;
      }
    }
  }
  if (options.excludeLocations?.length)
    params.nogos = options.excludeLocations.map(([lng, lat]) => `${lng},${lat},30,-1`).join("|");
  if (options.excludePolygons?.length)
    params.polygons = options.excludePolygons
      .map((ring) => [...ring.flat(), -1].join(","))
      .join("|");
  return params;
}
export function createBrouterProvider(ctx: IntegrationContext, endpoint: string): RoutingProvider {
  const url = `${endpoint.replace(/\/+$/u, "")}/brouter`;
  return {
    id: "brouter",
    priority: 5,
    supportedModes: ["cycling"],
    supportsExclusions: true,
    async getRoute(waypoints, mode, options = {}) {
      if (mode !== "cycling" || options.departAt || options.arriveBy)
        throw new ProviderDeclinedError(
          "unsupported",
          "BRouter supports untimed cycling routes only",
        );
      const params = brouterParameters(waypoints, options);
      const acquire = async (alternativeidx: number) => {
        const response = await ctx.http.getText(url, {
          params: { ...params, alternativeidx },
          timeoutMs: 35000,
          redirect: "error",
          maxBytes: MAX_RESPONSE_BYTES,
          contentTypes: GEOJSON_TYPES,
        });
        if (isNoRouteAnswer(response.status, response.body)) throw new BrouterNoRouteError();
        if (response.status < 200 || response.status >= 300)
          throw Object.assign(new Error(`BRouter error ${response.status}`), {
            status: response.status,
          });
        return mapBrouterRoute(parseEngineJson(response.body), waypoints, options);
      };
      let route: Awaited<ReturnType<typeof acquire>>;
      try {
        route = await acquire(0);
      } catch (error) {
        // No route is a successful, authoritative answer.
        if (error instanceof BrouterNoRouteError)
          return { waypoints, routes: [], activeRouteIndex: 0 };
        throw error;
      }
      const routes = [route];
      if (options.alternatives !== false) {
        try {
          const alt = await acquire(1);
          if (JSON.stringify(alt.geometry) !== JSON.stringify(route.geometry)) routes.push(alt);
        } catch {
          /* A missing alternative must not discard a useful primary route. */
        }
      }
      return { waypoints, routes, activeRouteIndex: 0 };
    },
  };
}
