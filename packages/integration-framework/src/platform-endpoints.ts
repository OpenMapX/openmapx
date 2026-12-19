import {
  configuredJsonMaxBytes,
  FetchJsonHttpError,
  type ResolvedPlatformEndpoint,
} from "@openmapx/core";
import {
  PLATFORM_ENDPOINTS,
  platformEndpointServiceId,
  resolvePlatformEndpoint,
} from "@openmapx/core/utils/platform-endpoints";
import type { PlatformEndpointId } from "@openmapx/extension-contracts";
import type { HttpClient, HttpClientOptions } from "./context";
import { isStadiaValhalla } from "./stadia";

export interface PlatformEndpointIntegration {
  manifest: { id?: string; endpointConfigKeys?: Record<string, string> };
  /** The integration's resolved configuration. */
  config: Record<string, unknown>;
}

/** A `requires:` entry as the host resolved it. */
export type RequiredServiceLookup = (
  serviceId: string,
) => { url: string; enabled: boolean } | null | undefined;

// A service selection can change without reactivating integrations. Once the API
// registry is live even an empty selection supersedes the activation snapshot.
let appliedPhotonServices: { photon: string | null; tachyon: string | null } | null = null;

export function setPhotonServices(services: typeof appliedPhotonServices): void {
  appliedPhotonServices = services;
}

export const GEORS_URL = "http://openmapx-geors:2322";

interface NominatimServices {
  geors: "enabled" | "blocked" | "off";
  nominatim: string | null;
}

let appliedNominatimServices: NominatimServices | null = null;

export function setNominatimServices(services: NominatimServices | null): void {
  appliedNominatimServices = services;
}

/** Bypass legacy caches and public fallback even while selection cannot be verified. */
export function isGeorsActive(): boolean {
  return appliedNominatimServices !== null && appliedNominatimServices.geors !== "off";
}

/** Local JSONv2 requests cannot redirect, including to a public address. */
export async function getGeorsJson<T>(
  http: HttpClient,
  url: string,
  options: HttpClientOptions,
): Promise<T> {
  if (appliedNominatimServices?.geors !== "enabled" || new URL(url).origin !== GEORS_URL)
    throw new Error("geors service unavailable");
  const response = await http.getResponse<T>(url, {
    ...options,
    redirect: "error",
    maxBytes: configuredJsonMaxBytes(),
    contentTypes: ["application/json"],
  });
  if (response.status < 200 || response.status >= 300)
    throw new FetchJsonHttpError("geors lookup failed", response.status);
  return response.body;
}

/** Only applied local services select Photon Geocoding automatically. An
 * endpoint setting alone must not opt the installation into hosted search. */
export function defaultGeocodingOrder(): string[] {
  return appliedPhotonServices?.tachyon || appliedPhotonServices?.photon
    ? ["geocoding-photon"]
    : ["geocoding-maptiler"];
}

export interface PhotonEndpoint extends ResolvedPlatformEndpoint {
  rejectRedirects?: boolean;
  sourceId: "photon" | "komoot" | "tachyon";
}

/** One decision for requests, the primary health probe and cache identity. */
export function resolvePhotonEndpoints(
  config: Record<string, unknown>,
  requiredService: RequiredServiceLookup,
  env?: Record<string, string | undefined>,
): [PhotonEndpoint] | [PhotonEndpoint, PhotonEndpoint] {
  function local(id: "photon" | "tachyon") {
    if (appliedPhotonServices) return appliedPhotonServices[id];
    const service = requiredService(id);
    return service?.enabled ? service.url : null;
  }

  const resolved = resolvePlatformEndpoint(
    "photon",
    {
      selfHostedUrl: local("photon"),
      configuredUrl: config.endpoint,
    },
    env,
  );
  if (!resolved) throw new Error("Photon has no endpoint");
  const host = URL.parse(resolved.url)?.hostname.toLowerCase().replace(/\.+$/, "");
  const komoot = host === "komoot.io" || host?.endsWith(".komoot.io");
  const photon: PhotonEndpoint = { ...resolved, sourceId: komoot ? "komoot" : "photon" };
  const url = local("tachyon");
  if (!url) return [photon];

  const tachyon: PhotonEndpoint = {
    url,
    source: "service",
    sourceId: "tachyon",
    rejectRedirects: true,
  };
  if (resolved.source === "service")
    return config.primaryEngine === "photon" ? [photon, tachyon] : [tachyon, photon];
  // Only an explicitly configured, non-Komoot host may back up local Tachyon.
  return komoot || resolved.source === "default"
    ? [tachyon]
    : [tachyon, { ...photon, rejectRedirects: true }];
}

/**
 * The instance of platform endpoint `id` an integration uses: its enabled
 * self-hosted requirement, then its own URL setting (`endpointConfigKeys`),
 * then the operator's URL, then the public default. The host answers
 * `ctx.resolvePlatformEndpoint` and resolves `${endpoint:<id>}` health checks
 * with this, so an integration's probe and its queries reach the same instance.
 */
export function resolveIntegrationPlatformEndpoint(
  integration: PlatformEndpointIntegration,
  requiredService: RequiredServiceLookup,
  id: PlatformEndpointId,
  env?: Record<string, string | undefined>,
): ResolvedPlatformEndpoint | null {
  if (id === "photon" && integration.manifest.id === "geocoding-photon") {
    const [{ url, source }] = resolvePhotonEndpoints(integration.config, requiredService, env);
    return { url, source };
  }
  if (id === "nominatim" && appliedNominatimServices) {
    const { geors, nominatim } = appliedNominatimServices;
    if (geors === "blocked") return null;
    if (geors === "enabled") return { url: GEORS_URL, source: "service" };
    const key = integration.manifest.endpointConfigKeys?.nominatim;
    return resolvePlatformEndpoint(
      id,
      { selfHostedUrl: nominatim, configuredUrl: key ? integration.config[key] : undefined },
      env,
    );
  }
  const serviceId = platformEndpointServiceId(id);
  const service =
    !PLATFORM_ENDPOINTS[id].capability && serviceId ? requiredService(serviceId) : null;
  const configKey = integration.manifest.endpointConfigKeys?.[id];
  const endpoint = resolvePlatformEndpoint(
    id,
    {
      selfHostedUrl: service?.enabled ? service.url : null,
      configuredUrl: configKey ? integration.config[configKey] : undefined,
    },
    env,
  );
  if (
    id === "valhalla" &&
    integration.manifest.id === "routing-valhalla" &&
    endpoint &&
    isStadiaValhalla(endpoint.url) &&
    !(typeof integration.config.apiKey === "string" && integration.config.apiKey.trim())
  )
    return null;
  return endpoint;
}
