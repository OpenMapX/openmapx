import { resolvePlatformEndpoint } from "@openmapx/core";
import { isStadiaValhalla } from "@openmapx/integration-framework";
import { serviceUrl } from "../services/service-registry.js";

/** Height sampling is independent of the routing integration's URL and secrets. */
export function valhallaEndpoint(path: string): string | null {
  const endpoint = resolvePlatformEndpoint("valhalla", { selfHostedUrl: serviceUrl("valhalla") });
  if (!endpoint) return null;
  const url = `${endpoint.url}${path}`;
  if (endpoint.source === "service") return url;
  const key = process.env.VALHALLA_API_KEY?.trim();
  if (!key) return isStadiaValhalla(endpoint.url) ? null : url;
  return `${url}?api_key=${encodeURIComponent(key)}`;
}
