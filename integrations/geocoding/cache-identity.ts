import { createHash } from "node:crypto";
import { getOsmQueryEngineState } from "@openmapx/core";
import {
  type HostIntegrationContext,
  isGeorsActive,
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
