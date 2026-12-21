import { isIP } from "node:net";
import { engineAddressClass } from "@openmapx/core/http/safe-download";
import {
  isPlatformEndpointId,
  PLATFORM_ENDPOINTS,
  resolvePlatformEndpoint,
} from "@openmapx/core/utils/platform-endpoints";
import {
  type IntegrationManifest,
  isStadiaValhalla,
  resolveIntegrationPlatformEndpoint,
} from "@openmapx/integration-framework";

// Only literal LAN addresses can opt out of TLS. Never infer trust from a DNS suffix.
export function engineUrlError(value: string): string | null {
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.hostname.includes("*"))
    return "Invalid engine endpoint. Remove URL credentials and use Endpoint authorization.";
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const address = isIP(host) ? engineAddressClass(host) : undefined;
  if (address === "blocked")
    return "Reserved or metadata addresses cannot be engine endpoints, even with HTTPS.";
  if (
    url.protocol === "https:" ||
    (url.protocol === "http:" && (host === "localhost" || address === "lan"))
  )
    return null;
  return "Engine endpoints require HTTPS except on localhost, loopback or private IP addresses.";
}

export interface EngineIntegration {
  id: string;
  isBuiltIn: boolean;
  config: Record<string, unknown>;
  manifest?: Pick<IntegrationManifest, "endpointConfigKeys" | "configSchema" | "requires">;
}

export function endpointKeys(integration: EngineIntegration) {
  const keys = new Map(Object.entries(integration.manifest?.endpointConfigKeys ?? {}));
  for (const { service } of integration.manifest?.requires ?? []) {
    // Standalone engines aren't platform endpoints. Sharing integrations use
    // the same MOTIS service and operator fallback without URL settings.
    if (service === "brouter" || service === "otp") keys.set(service, "endpoint");
    if (service === "motis" && !keys.has(service)) {
      keys.set(service, "");
      keys.set("transitous", "");
    }
  }
  return keys;
}

type ActiveIntegration = EngineIntegration & {
  resolvedServices?: Record<string, { enabled: boolean; url: string }>;
};
export function resolveEngine(
  integration: ActiveIntegration,
  id: string,
  env: Record<string, string | undefined> = process.env,
) {
  const service = (key: string) => integration.resolvedServices?.[key];
  if (isPlatformEndpointId(id))
    return resolveIntegrationPlatformEndpoint(
      { manifest: { ...integration.manifest, id: integration.id }, config: integration.config },
      service,
      id,
      env,
    );
  const local = service(id);
  if (local?.enabled) return { url: local.url, source: "service" as const };
  const url = integration.config.endpoint;
  if (typeof url === "string" && url.trim()) return { url: url.trim(), source: "setting" as const };
  return null;
}

export function motisOriginError(
  integration: ActiveIntegration,
  env: Record<string, string | undefined> = process.env,
) {
  if (
    !integration.isBuiltIn ||
    !integration.config.endpointAuthorization ||
    !integration.manifest?.endpointConfigKeys?.motis
  )
    return null;
  const primary = resolveEngine(integration, "motis", env);
  if (!primary || primary.source === "service") return null;
  const fallback = resolveEngine(integration, "transitous", env);
  if (fallback && URL.parse(primary.url)?.origin === URL.parse(fallback.url)?.origin)
    return "MOTIS and Transitous require separate origins when Endpoint authorization is set.";
  return null;
}

/** Optional engine credentials never make a working keyless installation unconfigured. */
export function requiredCredentials<T extends { key: string }>(
  integration: ActiveIntegration,
  credentials: T[],
) {
  if (!integration.isBuiltIn) return credentials;
  return credentials.filter(({ key }) => {
    if (key === "endpointAuthorization") return false;
    if (key === "apiKey" && integration.id === "routing-valhalla") {
      // Inspect the selected URL before the runtime filters out keyless Stadia.
      const service = integration.resolvedServices?.valhalla;
      const endpoint = resolvePlatformEndpoint("valhalla", {
        selfHostedUrl: service?.enabled ? service.url : null,
        configuredUrl: integration.config.endpoint,
      });
      return !!endpoint && isStadiaValhalla(endpoint.url);
    }
    return true;
  });
}

export function endpointSources(integration: ActiveIntegration) {
  if (!integration.isBuiltIn || !integration.manifest) return;
  const sources: Record<string, "service" | "setting" | "operator" | "default"> = {};
  for (const id of endpointKeys(integration).keys()) {
    const source = resolveEngine(integration, id)?.source;
    if (source) sources[id] = source;
  }
  return Object.keys(sources).length ? sources : undefined;
}

export function engineConfigurationError(
  integration: EngineIntegration,
  changes: Record<string, unknown>,
) {
  if (!integration.isBuiltIn) return null;
  for (const key of endpointKeys(integration).values()) {
    if (!key) continue;
    const value = changes[key];
    if (typeof value === "string" && value.trim()) {
      const error = engineUrlError(value);
      if (error) return error;
    }
  }
  return motisOriginError({ ...integration, config: { ...integration.config, ...changes } });
}

// Compose supplies some public defaults as environment variables, too.
export function isPublicEngineOrigin(id: string, url: string) {
  // Explicit hosted URLs still get public DNS checks and no private engine token.
  if (id === "valhalla" && isStadiaValhalla(url)) return true;
  const fallback = isPlatformEndpointId(id) && PLATFORM_ENDPOINTS[id].publicDefault;
  return !!fallback && URL.parse(url)?.origin === new URL(fallback).origin;
}

// One secret belongs to the engine, never to the independent Transitous fallback.
export function engineAuthorization(integration: EngineIntegration, id: string, url: string) {
  const value = integration.config.endpointAuthorization;
  if (
    !integration.isBuiltIn ||
    id === "transitous" ||
    !endpointKeys(integration).get(id) ||
    isPublicEngineOrigin(id, url) ||
    typeof value !== "string" ||
    !value.trim()
  )
    return;
  if (!validAuthorization(value)) return;
  return value.trim();
}

export function validAuthorization(value: string) {
  return /^[\x20-\x7e]+$/.test(value);
}
