import { services as coreServices } from "@openmapx/core/server";
import { resolvePhotonEndpoints } from "@openmapx/integration-framework";
import {
  configuredEngine,
  type EngineIntegration,
  endpointKeys,
  engineAuthorization,
  engineUrlError,
  isDefaultOrigin,
  validAuthorization,
} from "./engine-endpoints";
import type { IntegrationHttpPolicy } from "./integration-http-transport";

const coreServiceIds: ReadonlySet<string> = new Set(Object.values(coreServices.CORE_SERVICE_ID));

interface HttpServiceOwnership {
  extensionId?: string | null;
  serviceExtensionId?: (serviceId: string) => string | undefined;
}

/** A generation's exact hosts, never wildcard patterns or an extension-supplied request bypass. */
export function integrationHttpPolicy(
  integration: EngineIntegration,
  services: ReadonlyMap<string, { serviceId: string; url: string; enabled: boolean }>,
  env: Record<string, string | undefined> = process.env,
  ownership: HttpServiceOwnership = {},
): IntegrationHttpPolicy {
  const dynamicPhoton = integration.isBuiltIn && integration.id === "geocoding-photon";
  const hosts = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value !== "string" || !value.trim()) return;
    try {
      const url = new URL(value.trim());
      if (
        (url.protocol === "http:" || url.protocol === "https:") &&
        !url.username &&
        !url.password &&
        !url.hostname.includes("*")
      ) {
        hosts.add(url.hostname);
      }
    } catch {
      /* Invalid settings cannot authorize a destination. */
    }
  };
  for (const service of services.values()) {
    if (!service.enabled || (dynamicPhoton && ["photon", "tachyon"].includes(service.serviceId)))
      continue;
    const ownService =
      !coreServiceIds.has(service.serviceId) &&
      !!ownership.extensionId &&
      ownership.serviceExtensionId?.(service.serviceId) === ownership.extensionId;
    if (integration.isBuiltIn || ownService) add(service.url);
  }
  let authorization: IntegrationHttpPolicy["authorization"];
  if (integration.isBuiltIn) {
    const token = integration.config.endpointAuthorization;
    if (typeof token === "string" && token && !validAuthorization(token))
      return { configurationError: "Invalid Endpoint authorization header" };
    for (const [id, key] of endpointKeys(integration)) {
      const value = configuredEngine(integration, id, key, env);
      if (!value || (id !== "photon" && services.get(id)?.enabled)) continue;
      const error = engineUrlError(value);
      if (error) return { configurationError: error };
      if (isDefaultOrigin(id, value)) continue;
      if (!dynamicPhoton) add(value);
      const header = engineAuthorization(integration, id, value);
      if (header) authorization = { origin: new URL(value).origin, value: header };
    }
    const fields = integration.manifest?.configSchema?.properties as
      | Record<string, Record<string, unknown>>
      | undefined;
    for (const [key, field] of Object.entries(fields ?? {})) {
      if (field["x-openmapx-private-endpoint"] === true) add(integration.config[key]);
    }
    if (integration.id === "routing") add(env.DATA_MANAGER_URL?.trim() || "http://localhost:4000");
    if (integration.id === "transit-otp" && !integration.config.endpoint)
      add("http://localhost:8090");
  }
  if (dynamicPhoton) {
    // Photon and Tachyon can switch without a generation reload.
    const active = () => resolvePhotonEndpoints(integration.config, (id) => services.get(id), env);
    return {
      get allowPrivateHosts() {
        return [
          ...hosts,
          ...active()
            .filter((e) => e.source === "service" || !isDefaultOrigin("photon", e.url))
            .map((e) => new URL(e.url).hostname),
        ];
      },
      get authorization() {
        return active().some((e) => e.source === "operator" || e.source === "setting")
          ? authorization
          : undefined;
      },
    };
  }
  return { allowPrivateHosts: [...hosts], authorization };
}
