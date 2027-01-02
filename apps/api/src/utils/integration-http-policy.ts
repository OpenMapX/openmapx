import { isIP } from "node:net";
import { engineAddressClass } from "@openmapx/core/http/safe-download";
import { services as coreServices } from "@openmapx/core/server";
import { platformEndpointServiceId } from "@openmapx/core/utils/platform-endpoints";
import { PLATFORM_ENDPOINT_IDS } from "@openmapx/extension-contracts";
import { GEORS_URL, resolvePhotonEndpoints } from "@openmapx/integration-framework";
import {
  type EngineIntegration,
  endpointKeys,
  engineAuthorization,
  engineUrlError,
  isPublicEngineOrigin,
  motisOriginError,
  resolveEngine,
  validAuthorization,
} from "./engine-endpoints";
import type { IntegrationHttpPolicy } from "./integration-http-transport";

const coreServiceIds: ReadonlySet<string> = new Set(Object.values(coreServices.CORE_SERVICE_ID));
const platformEngineIds: ReadonlySet<string> = new Set(
  PLATFORM_ENDPOINT_IDS.flatMap((id) => platformEndpointServiceId(id) ?? []),
);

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

/** Reflect the same enabled same-package bindings used by the transport. */
export function hasOwnedService(integration: object): boolean {
  return (ownedServices.get(integration)?.size ?? 0) > 0;
}

// Only the built-in backup target can use its operator-selected storage.
// prepareS3Target validates the endpoint, bucket and private HTTP at setup.
// This grant never adds the bucket subdomain to the private DNS allowlist.
export function isBackupDestination(integration: EngineIntegration, url: URL) {
  if (!integration.isBuiltIn || integration.id !== "backup-target-s3") return false;
  const { endpoint, bucket: rawBucket, pathStyle } = integration.config;
  const bucket = typeof rawBucket === "string" ? rawBucket.trim() : "";
  const base = typeof endpoint === "string" ? URL.parse(endpoint) : null;
  if (
    !base ||
    base.protocol !== url.protocol ||
    base.port !== url.port ||
    !["http:", "https:"].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.pathname !== "/" ||
    base.search ||
    base.hash ||
    !bucket
  )
    return false;
  if (base.origin === url.origin)
    return url.pathname === `/${bucket}` || url.pathname.startsWith(`/${bucket}/`);
  return (
    pathStyle !== true &&
    base.protocol === "https:" &&
    /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) &&
    url.hostname === `${bucket}.${base.hostname}`
  );
}

/** Whether a `configSchema` field holds the address of a server. */
export function isAddressField(field: Record<string, unknown> | undefined): boolean {
  return (
    field?.["x-openmapx-secret"] !== true &&
    (field?.["x-openmapx-private-endpoint"] === true ||
      field?.format === "url" ||
      field?.format === "uri")
  );
}

/**
 * The addresses the administrator entered in URL settings. A value that still
 * equals the manifest's default was not entered, so it gets no exemption from
 * the public-address rule. Engine endpoints have their own resolution below,
 * in which a managed service takes precedence over an entered address.
 */
function enteredUrls(integration: EngineIntegration): URL[] {
  return addressUrls(integration).flatMap(({ url, entered }) => (entered ? [url] : []));
}

/** The current address of every URL setting, and whether the administrator entered it. */
function addressUrls(integration: EngineIntegration): { url: URL; entered: boolean }[] {
  const fields = integration.manifest?.configSchema?.properties as
    | Record<string, Record<string, unknown> | undefined>
    | undefined;
  const engines = new Set(integration.isBuiltIn ? endpointKeys(integration).values() : []);
  return Object.entries(fields ?? {}).flatMap(([key, field]) => {
    if (engines.has(key)) return [];
    const value = integration.config[key];
    if (!isAddressField(field) || typeof value !== "string") return [];
    const url = URL.parse(value.trim());
    return url &&
      (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password &&
      !url.hostname.includes("*")
      ? [{ url, entered: value !== field?.default }]
      : [];
  });
}

/** Whether the administrator gave this integration the address of a server. */
export function hasEnteredAddress(integration: EngineIntegration): boolean {
  return enteredUrls(integration).length > 0;
}

/** A literal address in the administrator's own network, such as `192.168.1.20`. */
function isLocalAddress(url: URL): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return host === "localhost" || (isIP(host) !== 0 && engineAddressClass(host) === "lan");
}

/** A generation's exact hosts, never wildcard patterns or an extension-supplied request bypass. */
export function integrationHttpPolicy(
  integration: EngineIntegration,
  services: ReadonlyMap<string, { serviceId: string; url: string; enabled: boolean }>,
  env: Record<string, string | undefined> = process.env,
  ownership: HttpServiceOwnership = {},
): IntegrationHttpPolicy {
  const dynamicNominatim =
    integration.isBuiltIn &&
    integration.manifest?.requires?.some(({ service }) => service === "geors");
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
    if (service.serviceId === "geors" || (dynamicNominatim && service.serviceId === "nominatim"))
      continue;
    if (!service.enabled || (dynamicPhoton && ["photon", "tachyon"].includes(service.serviceId)))
      continue;
    const ownService =
      !coreServiceIds.has(service.serviceId) &&
      !!ownership.extensionId &&
      ownership.serviceExtensionId?.(service.serviceId) === ownership.extensionId;
    if (ownService) owned.set(service.serviceId, service.url);
    // An extension may also ask the data engines its manifest requires, such as
    // MOTIS, but neither the core services nor those of another extension.
    if (integration.isBuiltIn || ownService || platformEngineIds.has(service.serviceId))
      add(service.url);
  }
  const entered = enteredUrls(integration);
  // Every address the administrator entered may be private. Those of engines,
  // and literal addresses of the local network, also belong to this instance.
  const trusted = entered.map((url) => url.origin);
  const origins = entered.filter(isLocalAddress).map((url) => url.origin);
  let authorization: IntegrationHttpPolicy["authorization"];
  const token = integration.config.endpointAuthorization;
  const invalidToken = typeof token === "string" && token && !validAuthorization(token);
  const geocodingAuth = dynamicNominatim && integration.manifest?.endpointConfigKeys?.nominatim;
  if (integration.isBuiltIn) {
    const active = { ...integration, resolvedServices: Object.fromEntries(services) };
    if (invalidToken && !geocodingAuth)
      return { configurationError: "Invalid Endpoint authorization header" };
    const conflict = motisOriginError(active, env);
    if (conflict) return { configurationError: conflict };
    for (const id of endpointKeys(integration).keys()) {
      if (dynamicNominatim && id === "nominatim") continue;
      // Dynamic Photon bindings, including credentials, are evaluated on every dispatch.
      if (dynamicPhoton) continue;
      const endpoint = resolveEngine(active, id, env);
      if (!endpoint || endpoint.source === "service" || endpoint.source === "default") continue;
      const value = endpoint.url;
      const error = engineUrlError(value);
      if (error) return { configurationError: error };
      if (isPublicEngineOrigin(id, value)) continue;
      const origin = new URL(value).origin;
      origins.push(origin);
      const header = engineAuthorization(integration, id, value);
      if (header) authorization = { origin, value: header };
    }
    if (integration.id === "routing") add(env.DATA_MANAGER_URL?.trim() || "http://localhost:4000");
  } else if (!invalidToken && typeof token === "string" && token.trim()) {
    // With a single address there is no doubt which server the token is for.
    const [endpoint, ...others] = addressUrls(integration);
    if (endpoint && others.length === 0 && !engineUrlError(endpoint.url.href))
      authorization = { origin: endpoint.url.origin, value: token.trim() };
  }
  if (!integration.isBuiltIn && invalidToken)
    return { configurationError: "Invalid Endpoint authorization header" };
  if (dynamicNominatim) {
    // Re-resolve on dispatch. A generation may outlive both an opt-in and
    // an opt-out. Leave sharing integrations' separate MOTIS grants intact.
    const active = { ...integration, resolvedServices: Object.fromEntries(services) };
    function current(): IntegrationHttpPolicy {
      const endpoint = resolveEngine(active, "nominatim", env);
      if (!endpoint) return {};
      const { url, source } = endpoint;
      if (source === "service")
        return url === GEORS_URL
          ? { engineOrigins: [GEORS_URL] }
          : { allowPrivateHosts: [new URL(url).hostname] };
      if (!geocodingAuth) return {};
      if (invalidToken) return { configurationError: "Invalid Endpoint authorization header" };
      if (source === "default") return {};
      const error = engineUrlError(url);
      if (error) return { configurationError: error };
      if (isPublicEngineOrigin("nominatim", url)) return {};
      const origin = new URL(url).origin;
      const value = engineAuthorization(integration, "nominatim", url);
      return { engineOrigins: [origin], authorization: value ? { origin, value } : undefined };
    }
    return {
      get configurationError() {
        return current().configurationError;
      },
      get allowPrivateHosts() {
        return [...hosts, ...(current().allowPrivateHosts ?? [])];
      },
      get engineOrigins() {
        return [...trusted, ...origins, ...(current().engineOrigins ?? [])];
      },
      get managedOrigins() {
        return [...origins, ...(current().engineOrigins ?? [])];
      },
      get authorization() {
        return current().authorization ?? authorization;
      },
    };
  }
  if (dynamicPhoton) {
    function current(): IntegrationHttpPolicy {
      const active = resolvePhotonEndpoints(integration.config, (id) => services.get(id), env);
      const primary = active[0];
      if (!primary || primary.sourceId === "overpass-ch-geocoding") return {};
      if (primary.source === "service")
        return { allowPrivateHosts: active.map((e) => new URL(e.url).hostname) };
      const error = engineUrlError(primary.url);
      if (error) return { configurationError: error };
      const origin = new URL(primary.url).origin;
      const value = engineAuthorization(integration, "photon", primary.url);
      return { engineOrigins: [origin], authorization: value ? { origin, value } : undefined };
    }
    return {
      get configurationError() {
        return current().configurationError;
      },
      get allowPrivateHosts() {
        return [...hosts, ...(current().allowPrivateHosts ?? [])];
      },
      get engineOrigins() {
        return current().engineOrigins ?? [];
      },
      get managedOrigins() {
        return current().engineOrigins ?? [];
      },
      get authorization() {
        return current().authorization;
      },
    };
  }
  return {
    allowPrivateHosts: [...hosts],
    engineOrigins: [...new Set([...trusted, ...origins])],
    managedOrigins: origins,
    authorization,
  };
}
