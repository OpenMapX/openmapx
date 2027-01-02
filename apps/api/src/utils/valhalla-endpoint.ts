import { isStadiaValhalla } from "@openmapx/integration-framework";
import { getIntegration } from "../integration-host.js";
import { serviceUrl } from "../services/service-registry.js";
import { engineUrlError } from "./engine-endpoints.js";

/** Routing credentials and URL settings never authorize height sampling. */
export function valhallaEndpoint(path: "/height"): { url: string; managed: boolean } | null {
  const local = serviceUrl("valhalla");
  if (local)
    return process.env.SERVICE_VALHALLA_BUILD_ELEVATION?.toLowerCase() === "false"
      ? null
      : { url: `${local}${path}`, managed: true };
  const declared = process.env.VALHALLA_HEIGHT_CONTROLLED_ENDPOINT?.trim();
  if (
    !declared ||
    !getIntegration("routing-valhalla")?.enabled ||
    engineUrlError(declared) ||
    // Height requests carry no key, which the hosted service requires.
    isStadiaValhalla(declared)
  )
    return null;
  return { url: `${declared.replace(/\/+$/u, "")}${path}`, managed: false };
}
