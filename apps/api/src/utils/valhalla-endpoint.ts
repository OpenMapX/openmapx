import { resolvePlatformEndpoint } from "@openmapx/core";
import { isStadiaValhalla } from "@openmapx/integration-framework";
import { serviceUrl } from "../services/service-registry.js";

/** Only the credential-free URL identifies the server in the elevation cache. */
export function valhallaEndpoint(path: string): { url: string; apiKey?: string } | null {
  const endpoint = resolvePlatformEndpoint("valhalla", { selfHostedUrl: serviceUrl("valhalla") });
  if (!endpoint) return null;
  const base = URL.parse(endpoint.url);
  if (
    !base ||
    !["http:", "https:"].includes(base.protocol) ||
    base.username ||
    base.password ||
    endpoint.url.includes("?") ||
    endpoint.url.includes("#")
  )
    return null;
  const url = `${endpoint.url}${path}`;
  if (endpoint.source === "service") return { url };
  const apiKey = process.env.VALHALLA_API_KEY?.trim();
  if (!apiKey) return isStadiaValhalla(endpoint.url) ? null : { url };
  return { url, apiKey };
}
