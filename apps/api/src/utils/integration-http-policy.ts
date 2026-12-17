import { services as coreServices } from "@openmapx/core/server";
import { resolvePlatformEndpoint } from "@openmapx/core/utils/platform-endpoints";
import { resolvePhotonEndpoints } from "@openmapx/integration-framework";
import {
  type EngineIntegration,
  endpointKeys,
  engineAuthorization,
  engineUrlError,
  isDefaultOrigin,
  motisOriginError,
  resolveEngine,
  validAuthorization,
} from "./engine-endpoints";
import type { IntegrationHttpPolicy } from "./integration-http-transport";

const coreServiceIds: ReadonlySet<string> = new Set(Object.values(coreServices.CORE_SERVICE_ID));

interface HttpServiceOwnership {
  extensionId?: string | null;
  serviceExtensionId?: (serviceId: string) => string | undefined;
}

// Only the host knows both package owners. Keep the approved bindings with
// this generation for manifest health probes as well as requests.
const ownedServices = new WeakMap<object, Map<string, string>>();
export function ownedHealthService(integration: object, id: string) {
  return ownedServices.get(integration)?.get(id);
}

/** A generation's exact hosts, never wildcard patterns or an extension-supplied request bypass. */
export function integrationHttpPolicy(
  integration: EngineIntegration,
  services: ReadonlyMap<string, { serviceId: string; url: string; enabled: boolean }>,
  env: Record<string, string | undefined> = process.env,
  ownership: HttpServiceOwnership = {},
): IntegrationHttpPolicy {
  const dynamicPhoton = integration.isBuiltIn && integration.id === "geocoding-photon";
  const owned = new Map<string, string>();
  if (!integration.isBuiltIn) ownedServices.set(integration, owned);
  const hosts = new Set<string>();
  const add = (value: unknown) => {
    const url = typeof value === "string" ? URL.parse(value) : null;
    if (
      url &&
      (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password &&
      !url.hostname.includes("*")
    )
      hosts.add(url.hostname);
  };
  for (const service of services.values()) {
    if (!service.enabled || (dynamicPhoton && ["photon", "tachyon"].includes(service.serviceId)))
      continue;
    const ownService =
      !coreServiceIds.has(service.serviceId) &&
      !!ownership.extensionId &&
      ownership.serviceExtensionId?.(service.serviceId) === ownership.extensionId;
    if (ownService) owned.set(service.serviceId, service.url);
    if (integration.isBuiltIn || ownService) add(service.url);
  }
  const origins: string[] = [];
  let authorization: IntegrationHttpPolicy["authorization"];
  if (integration.isBuiltIn) {
    const active = { ...integration, resolvedServices: Object.fromEntries(services) };
    const token = integration.config.endpointAuthorization;
    if (typeof token === "string" && token && !validAuthorization(token))
      return { configurationError: "Invalid Endpoint authorization header" };
    const conflict = motisOriginError(active, env);
    if (conflict) return { configurationError: conflict };
    for (const id of endpointKeys(integration).keys()) {
      // Photon can switch away from a local service without a reload. Validate
      // its configured backup now, then restrict each request to active URLs.
      const endpoint = dynamicPhoton
        ? resolvePlatformEndpoint("photon", { configuredUrl: integration.config.endpoint }, env)
        : resolveEngine(active, id, env);
      if (!endpoint || endpoint.source === "service" || endpoint.source === "default") continue;
      const value = endpoint.url;
      const error = engineUrlError(value);
      if (error) return { configurationError: error };
      if (isDefaultOrigin(id, value)) continue;
      const origin = new URL(value).origin;
      origins.push(origin);
      const header = engineAuthorization(integration, id, value);
      if (header) authorization = { origin, value: header };
    }
    const fields = integration.manifest?.configSchema?.properties as
      | Record<string, Record<string, unknown>>
      | undefined;
    for (const [key, field] of Object.entries(fields ?? {})) {
      if (field["x-openmapx-private-endpoint"] === true) add(integration.config[key]);
    }
    if (integration.id === "routing") add(env.DATA_MANAGER_URL?.trim() || "http://localhost:4000");
  }
  if (dynamicPhoton) {
    // Photon and Tachyon can switch without a generation reload.
    const active = () => resolvePhotonEndpoints(integration.config, (id) => services.get(id), env);
    return {
      get allowPrivateHosts() {
        return [
          ...hosts,
          ...active()
            .filter((e) => e.source === "service")
            .map((e) => new URL(e.url).hostname),
        ];
      },
      get engineOrigins() {
        return active().some((e) => e.source === "operator" || e.source === "setting")
          ? origins
          : [];
      },
      get authorization() {
        return this.engineOrigins?.length ? authorization : undefined;
      },
    };
  }
  return { allowPrivateHosts: [...hosts], engineOrigins: origins, authorization };
}
