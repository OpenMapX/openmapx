import { createHash } from "node:crypto";
import { getOsmQueryEngineState } from "@openmapx/core";
import {
  type HostIntegrationContext,
  isGeorsActive,
  type LoadedIntegration,
  resolveIntegrationPlatformEndpoint,
  resolvePhotonEndpoints,
} from "@openmapx/integration-framework";

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, child]) => [key, canonical(child)]),
    );
  }
  return value;
}

function searchEndpoint(integration: LoadedIntegration) {
  const id = integration.id.slice("geocoding-".length);
  if (
    !integration.id.startsWith("geocoding-") ||
    (id !== "nominatim" && id !== "pelias" && id !== "photon" && id !== "motis")
  )
    return null;
  if (!id || !integration.isBuiltIn) return null;
  return resolveIntegrationPlatformEndpoint(
    integration,
    (key) => integration.resolvedServices?.[key],
    id,
  );
}

/** Only an active built-in service can join another local engine in the same request. */
export function managedGeocoder(ctx: HostIntegrationContext, id: string) {
  const entry = ctx.getIntegrationsByDomain("geocoding").find((i) => i.id === id);
  return !!entry && searchEndpoint(entry)?.source === "service";
}

export function remoteSearch(ctx: HostIntegrationContext) {
  const primary = ctx.getProviderOrder("geocoding")[0];
  return !primary || !managedGeocoder(ctx, primary);
}

/**
 * Hash configuration; credentials may affect identity but never appear in keys.
 * The selected chain enters as the geocoding order fingerprint, which names the
 * served geocoders in order and is derived from ids alone, so it holds across
 * restarts and changes whenever the chain does, an environment override
 * included.
 */
export function geocodingCacheIdentity(ctx: HostIntegrationContext): string {
  const providers = ctx
    .getIntegrationsByDomain("geocoding")
    .map((integration) => ({
      id: integration.id,
      config: integration.config,
      services: integration.resolvedServices,
      endpoint: searchEndpoint(integration),
      photon:
        integration.id === "geocoding-photon"
          ? resolvePhotonEndpoints(integration.config, (id) => integration.resolvedServices?.[id])
          : undefined,
      version: integration.manifest?.version,
      sources: integration.manifest?.dataSources,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  // The aggregate asks from its own context. Service bindings belong to geocoding.
  const owner = ctx.id === "geocoding" ? undefined : providers.find(({ id }) => id === "geocoding");
  const services = ["geocoder", "nominatim"].map((key) => [
    key,
    owner ? (owner.services?.[key] ?? null) : ctx.getRequiredService(key),
  ]);
  return createHash("sha256")
    .update(
      JSON.stringify(
        canonical({
          version: 2,
          chain: ctx.getProviderOrderFingerprint("geocoding"),
          config: owner?.config ?? ctx.config,
          providers,
          services,
          osmQueryEngines:
            getOsmQueryEngineState()
              .engines.map((engine) => engine.serviceId)
              .join(",") || "none",
        }),
      ),
    )
    .digest("hex");
}

// Local imports swap independently of the integration configuration. Do not
// replay a previous generation, or disable caches for unrelated search chains.
export function usesGeorsSearch(ctx: HostIntegrationContext) {
  return isGeorsActive() && ctx.getProviderOrder("geocoding").includes("geocoding-nominatim");
}
