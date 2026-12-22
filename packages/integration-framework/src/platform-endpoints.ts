import {
  configuredJsonMaxBytes,
  FetchJsonHttpError,
  type ResolvedPlatformEndpoint,
} from "@openmapx/core";
import { parseRetryAfterMs } from "@openmapx/core/retry-after";
import {
  isControlledEngineUrl,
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
interface AppliedPhotonServices {
  photon: string | null;
  tachyon: string | null;
  /** Positive proof from the current host generation. Selection alone is insufficient. */
  validUntilMs?: number;
  ready?: { photon?: boolean; tachyon?: boolean };
  tachyonCoverage?: { countries: string[]; towns: boolean };
}
let appliedPhotonServices: AppliedPhotonServices | null = null;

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
  return getGeocoderJson<T>(http, url, options);
}

/** Keep each query and any credential on the exact selected engine. */
export async function getGeocoderJson<T>(
  http: HttpClient,
  url: string,
  options: HttpClientOptions,
): Promise<T> {
  const response = await http.getResponse<T>(url, {
    ...options,
    redirect: "error",
    maxBytes: configuredJsonMaxBytes(),
    contentTypes: ["application/json", "application/geo+json"],
    responseHeaders: ["retry-after"],
  });
  if (response.status < 200 || response.status >= 300)
    throw new FetchJsonHttpError(
      `Geocoder HTTP ${response.status}`,
      response.status,
      parseRetryAfterMs(response.headers["retry-after"]) ?? undefined,
    );
  return response.body;
}

/** Only applied local services select Photon Geocoding automatically. An
 * endpoint setting alone must not opt the installation into hosted search. */
export function defaultGeocodingOrder(): string[] {
  return appliedPhotonServices?.tachyon || appliedPhotonServices?.photon
    ? ["geocoding-photon"]
    : [];
}

export interface PhotonEndpoint extends ResolvedPlatformEndpoint {
  rejectRedirects?: boolean;
  sourceId: "photon" | "overpass-ch-geocoding" | "tachyon";
}

function hostedPhoton(config: Record<string, unknown>): PhotonEndpoint | undefined {
  if (
    config.overpassChPlan !== "paid-approved" ||
    typeof config.overpassChKey !== "string" ||
    !/^[!-~]+$/.test(config.overpassChKey)
  )
    return;
  return {
    url: "https://api.overpass.ch/v1/geocode",
    source: "setting",
    sourceId: "overpass-ch-geocoding",
    rejectRedirects: true,
  };
}

/** A free-text query has unknown geography, even when accompanied by a map
 * centre. Inventory is useful for disclosure, never to infer a coverage gap. */
export function photonSearchInfo(config: Record<string, unknown>) {
  const local = appliedPhotonServices;
  if (!local || !(local.photon || local.tachyon) || config.overpassChMode === "primary") return;
  const manual = config.overpassChMode === "manual" || config.overpassChMode === "outage";
  return {
    ...(local.tachyon && (local.validUntilMs ?? 0) > Date.now() ? local.tachyonCoverage : {}),
    tachyon: !!local.tachyon,
    ...(manual && hostedPhoton(config) ? { online: "overpass.ch" as const } : {}),
  };
}

/** Bind approval to the same selection throughout the request, including
 * quota admission. A new host snapshot invalidates an in-flight transition. */
export function capturePhotonBackup(config: Record<string, unknown>, reason: "manual" | "outage") {
  const snapshot = appliedPhotonServices;
  return () => {
    if (!snapshot || snapshot !== appliedPhotonServices || !photonSearchInfo(config)?.online)
      return;
    if (
      reason === "outage" &&
      (config.overpassChMode !== "outage" ||
        !((snapshot.validUntilMs ?? 0) > Date.now()) ||
        (snapshot.photon && !snapshot.ready?.photon) ||
        (snapshot.tachyon && !snapshot.ready?.tachyon))
    )
      return;
    return hostedPhoton(config);
  };
}

/** One decision for requests, the primary health probe and cache identity. */
export function resolvePhotonEndpoints(
  config: Record<string, unknown>,
  requiredService: RequiredServiceLookup,
  env?: Record<string, string | undefined>,
): [] | [PhotonEndpoint] | [PhotonEndpoint, PhotonEndpoint] {
  function local(id: "photon" | "tachyon"): PhotonEndpoint | null {
    const service = requiredService(id);
    const url = appliedPhotonServices
      ? appliedPhotonServices[id]
      : service?.enabled
        ? service.url
        : null;
    if (!url) return null;
    const endpoint = resolvePlatformEndpoint("photon", { selfHostedUrl: url }, {});
    return endpoint ? { ...endpoint, sourceId: id, rejectRedirects: true } : null;
  }

  // An explicit primary remains primary across local service changes.
  if (config.overpassChMode === "primary") {
    const hosted = hostedPhoton(config);
    return hosted ? [hosted] : [];
  }
  const tachyon = local("tachyon");
  const photon = local("photon");
  if (tachyon && photon)
    return config.primaryEngine === "photon" ? [photon, tachyon] : [tachyon, photon];
  if (tachyon) return [tachyon];
  if (photon) return [photon];
  // Removing the local index must never promote a backup or an old URL.
  if (config.overpassChMode === "manual" || config.overpassChMode === "outage") return [];
  const endpoint = resolvePlatformEndpoint("photon", { configuredUrl: config.endpoint }, env);
  return endpoint && isControlledEngineUrl(endpoint.url, config.controlledEndpoint)
    ? [{ ...endpoint, sourceId: "photon", rejectRedirects: true }]
    : [];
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
    const [primary] = resolvePhotonEndpoints(integration.config, requiredService, env);
    return primary ? { url: primary.url, source: primary.source } : null;
  }
  if (id === "nominatim" && appliedNominatimServices) {
    const { geors, nominatim } = appliedNominatimServices;
    if (geors === "blocked") return null;
    if (geors === "enabled") return { url: GEORS_URL, source: "service" };
    const key = integration.manifest.endpointConfigKeys?.nominatim;
    const selected = resolvePlatformEndpoint(
      id,
      { selfHostedUrl: nominatim, configuredUrl: key ? integration.config[key] : undefined },
      env,
    );
    return selected &&
      (selected.source === "service" ||
        isControlledEngineUrl(selected.url, integration.config.controlledEndpoint))
      ? selected
      : null;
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
    endpoint &&
    endpoint.source !== "service" &&
    ["nominatim", "pelias", "photon", "osrm", "valhalla"].includes(id) &&
    !isControlledEngineUrl(endpoint.url, integration.config.controlledEndpoint)
  )
    return null;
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
