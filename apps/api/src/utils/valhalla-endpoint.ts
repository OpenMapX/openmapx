import { resolvePlatformEndpoint } from "@openmapx/core";
import { isStadiaValhalla } from "@openmapx/integration-framework";
import { getIntegration } from "../integration-host.js";
import { serviceUrl } from "../services/service-registry.js";
import { engineUrlError } from "./engine-endpoints.js";

/** Only the credential-free URL identifies the server in the elevation cache. */
export function valhallaEndpoint(path: string): { url: string; apiKey?: string } | null {
  const endpoint = resolvePlatformEndpoint("valhalla", { selfHostedUrl: serviceUrl("valhalla") });
  if (!endpoint) return null;
  const url = `${endpoint.url}${path}`;
  if (endpoint.source === "service")
    return process.env.SERVICE_VALHALLA_BUILD_ELEVATION?.toLowerCase() === "false" ? null : { url };

  // Remote sampling sends route geometry. Only enabled integrations publish
  // their supplier disclosures, even when another engine calculated the route.
  if (
    !getIntegration("routing-valhalla")?.enabled ||
    engineUrlError(endpoint.url) ||
    endpoint.url.includes("?") ||
    endpoint.url.includes("#")
  )
    return null;
  const apiKey = process.env.VALHALLA_API_KEY?.trim();
  if (!apiKey) return isStadiaValhalla(endpoint.url) ? null : { url };
  return { url, apiKey };
}
