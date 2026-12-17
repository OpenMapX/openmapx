import { BlockList, isIP } from "node:net";
import { isPlatformEndpointId, PLATFORM_ENDPOINTS } from "@openmapx/core/utils/platform-endpoints";
import {
  type IntegrationManifest,
  isStadiaValhalla,
  resolveIntegrationPlatformEndpoint,
} from "@openmapx/integration-framework";

const local = new BlockList();
for (const [prefix, bits] of [
  ["127.0.0.0", 8],
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
] as const)
  local.addSubnet(prefix, bits);
local.addAddress("::1", "ipv6");
local.addSubnet("fc00::", 7, "ipv6");

// Only literal LAN addresses can opt out of TLS. Never infer trust from a DNS suffix.
export function engineUrlError(value: string): string | null {
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.hostname.includes("*"))
    return "Invalid engine endpoint. Remove URL credentials and use Endpoint authorization.";
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (
    url.protocol === "https:" ||
    (url.protocol === "http:" &&
      (host === "localhost" ||
        (isIP(host) && local.check(host, isIP(host) === 6 ? "ipv6" : "ipv4"))))
  )
    return null;
  return "Engine endpoints require HTTPS except on localhost, loopback or private IP addresses.";
}

export interface EngineIntegration {
  id: string;
  isBuiltIn: boolean;
  config: Record<string, unknown>;
  manifest?: Pick<IntegrationManifest, "endpointConfigKeys" | "configSchema" | "healthCheck">;
}

export function endpointKeys(integration: EngineIntegration) {
  const keys = new Map(Object.entries(integration.manifest?.endpointConfigKeys ?? {}));
  if (integration.id === "routing-brouter") keys.set("brouter", "endpoint");
  if (integration.id === "transit-otp") keys.set("otp", "endpoint");
  // Sharing integrations declare operator endpoints through their health probes.
  const checks = integration.manifest?.healthCheck;
  for (const probe of Array.isArray(checks) ? checks : [checks]) {
    const id = probe?.urlTemplate?.match(/^\$\{endpoint:(motis|transitous)\}/)?.[1];
    if (id && !keys.has(id)) keys.set(id, "");
  }
  return keys;
}

type ActiveIntegration = EngineIntegration & {
  resolvedServices?: Record<string, { enabled: boolean; url: string }>;
};
function resolveEngine(integration: ActiveIntegration, id: string) {
  if (!isPlatformEndpointId(id)) return;
  return resolveIntegrationPlatformEndpoint(
    { manifest: { ...integration.manifest, id: integration.id }, config: integration.config },
    (key) => integration.resolvedServices?.[key],
    id,
  );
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
      const endpoint = resolveEngine(integration, "valhalla");
      return !endpoint || isStadiaValhalla(endpoint.url);
    }
    return true;
  });
}

export function endpointSources(integration: ActiveIntegration) {
  if (!integration.isBuiltIn || !integration.manifest) return;
  const sources: Record<string, "service" | "setting" | "operator" | "default"> = {};
  for (const [id, key] of endpointKeys(integration)) {
    const service = integration.resolvedServices?.[id];
    const source = isPlatformEndpointId(id)
      ? resolveEngine(integration, id)?.source
      : service?.enabled
        ? "service"
        : integration.config[key]
          ? "setting"
          : id === "otp"
            ? "default"
            : undefined;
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
  return null;
}

export function configuredEngine(
  integration: EngineIntegration,
  id: string,
  key: string,
  env: Record<string, string | undefined>,
) {
  const value = key && integration.config[key];
  return (
    (typeof value === "string" && value.trim()) ||
    (isPlatformEndpointId(id) ? env[PLATFORM_ENDPOINTS[id].envVar]?.trim() : undefined)
  );
}

// Compose supplies some public defaults as environment variables, too.
export function isDefaultOrigin(id: string, url: string) {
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
    isDefaultOrigin(id, url) ||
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
