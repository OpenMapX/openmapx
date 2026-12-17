import { relateCoverage } from "@openmapx/core/coverage";
import { getOsmQueryEngineState } from "@openmapx/core/utils/osm-query-state";
import {
  type CapturedContributorCatalogue,
  captureIntegrationContributorCatalogue,
  collectOrderedProviders,
  type HostIntegrationContext,
  type OrderedProvider,
  orderByCoverage,
  resolveCapturedContributors,
  UNLISTED_BY_DOMAIN,
} from "@openmapx/integration-framework";
import { runWithProviderHealth } from "@openmapx/integration-framework/provider-execution";
import { type ContributingRecord, withContributors } from "@openmapx/mobility-core/contributors";
import type { GeocodingProvider } from "@openmapx/provider-kit/geocoding";

/**
 * Selected entries already warned about, per context. A reload builds new
 * contexts, so each reload warns once about each entry it cannot serve.
 */
const warnedEntries = new WeakMap<HostIntegrationContext, Set<string>>();

// Only built-ins importing the managed OSM extract opt in. Their reverse
// method must distinguish a genuine miss from an upstream failure.
type Geocoder = GeocodingProvider & {
  readonly reverseGeocodeInExtract?: GeocodingProvider["reverseGeocode"];
};

/**
 * The operator's selection of geocoders, in order: only listed integrations
 * are asked. The registered providers are used as they are, never copied.
 */
function selectedChain(ctx: HostIntegrationContext): OrderedProvider<Geocoder>[] {
  const chain = collectOrderedProviders<Geocoder>(ctx, "geocoding", {
    unlisted: UNLISTED_BY_DOMAIN.geocoding,
  });
  const served = new Set(chain.map((entry) => entry.integrationId));
  const missing = ctx.getProviderOrder("geocoding").filter((id) => !served.has(id));
  if (missing.length > 0) {
    let warned = warnedEntries.get(ctx);
    if (!warned) {
      warned = new Set();
      warnedEntries.set(ctx, warned);
    }
    for (const id of missing) {
      if (warned.has(id)) continue;
      warned.add(id);
      ctx.log.warn(
        `geocoding provider order names "${id}", which is not a loaded geocoder; skipping it`,
      );
    }
  }
  if (chain.length === 0) throw new Error("No geocoding provider is selected and loaded");
  return chain;
}

/**
 * Stamp each result with the integration ID of the geocoder that produced it.
 * This travels with the data through the response and the Redis/in-memory
 * caches, so downstream attribution credits the served provider rather than
 * every provider in the chain — and being carried per-item it is immune to the
 * cross-request races a shared "last provider" field would suffer. Only fills
 * the tag when absent so a pre-tagging provider wins.
 */
function tagProvider<T extends ContributingRecord & { provider?: string; sourceIds?: string[] }>(
  catalogue: CapturedContributorCatalogue,
  results: T[],
  integrationId: string,
): T[] {
  return results.map((record) => tagRecord(catalogue, record, integrationId));
}

function tagRecord<T extends ContributingRecord & { provider?: string; sourceIds?: string[] }>(
  catalogue: CapturedContributorCatalogue,
  record: T,
  integrationId: string,
): T {
  const provider = record.provider ?? integrationId;
  const declared = catalogue.declaredByIntegration.get(provider) ?? [];
  const tagged = { ...record, provider };
  if (record.contributors === undefined && declared.length === 0 && !catalogue.hasRuntime)
    return tagged;
  const contributors = resolveCapturedContributors(catalogue, provider, record, true);
  return withContributors(tagged, contributors);
}

/**
 * Returns a GeocodingProvider that tries the operator's selected geocoders in
 * order (the geocoding integration's `providerOrder`, by integration id). The
 * first one with results answers; an error moves on to the next. When none has
 * results and one of them failed, the call fails with that error: "nothing
 * found" requires all geocoders to agree, except for a covered reverse lookup.
 *
 * The selection is resolved at call time, so a call fails with "No geocoding
 * provider is selected and loaded" when none of it is loaded. Each result
 * carries a `provider` tag (the serving integration ID) via tagProvider.
 */
export function getGeocodingProvider(
  ctx: HostIntegrationContext,
  excludedAutocomplete?: ReadonlySet<string>,
): GeocodingProvider {
  return {
    async geocode(query, lang, proximity) {
      const chain = selectedChain(ctx);
      let failure: unknown;
      let failed = false;
      for (const { provider, integrationId } of chain) {
        try {
          const catalogue = captureIntegrationContributorCatalogue(ctx, "geocoding");
          const results = await runWithProviderHealth(ctx.providerHealth, integrationId, () =>
            provider.geocode(query, lang, proximity),
          );
          if (results.length > 0) return tagProvider(catalogue, results, integrationId);
        } catch (err) {
          failure = err;
          failed = true;
        }
      }
      if (failed) throw failure;
      return [];
    },
    async autocomplete(query, lang, bias, context) {
      const chain = selectedChain(ctx);
      let failure: unknown;
      let failed = false;
      for (const { provider, integrationId } of chain) {
        context?.signal.throwIfAborted();
        if (excludedAutocomplete?.has(integrationId)) continue;
        try {
          const catalogue = captureIntegrationContributorCatalogue(ctx, "geocoding");
          const results = await runWithProviderHealth(ctx.providerHealth, integrationId, () =>
            provider.autocomplete(query, lang, bias, context),
          );
          if (results.length > 0) return tagProvider(catalogue, results, integrationId);
        } catch (err) {
          failure = err;
          failed = true;
        }
      }
      if (failed) throw failure;
      return [];
    },
    async reverseGeocode(lat, lng, lang) {
      return prepareReverseLookup(ctx, lat, lng, lang).run();
    },
  };
}

/** Decide eligibility and cache policy against the same extract snapshot. */
export function prepareReverseLookup(
  ctx: HostIntegrationContext,
  lat: number,
  lng: number,
  lang?: string,
) {
  const extract = getOsmQueryEngineState().extractCoverage;
  let failure: unknown;
  let failed = false;
  const chain = orderByCoverage(
    selectedChain(ctx),
    ({ provider }) =>
      provider.reverseGeocodeInExtract ? relateCoverage(extract, [lng, lat]) : "unknown",
    (_, error) => {
      failure = error;
      failed = true;
    },
  );
  return {
    // Keep the existing key when no selected provider has a known boundary.
    coverageKey: failed
      ? null
      : chain
          .filter(({ coverage }) => coverage !== "unknown")
          .map(({ candidate, coverage }) => `:${candidate.integrationId}=${coverage}`)
          .join(""),
    async run() {
      for (const {
        candidate: { provider, integrationId },
        coverage,
        partial,
      } of chain) {
        // A reverse result cannot carry an incomplete-area marker.
        if (partial) continue;
        try {
          const catalogue = captureIntegrationContributorCatalogue(ctx, "geocoding");
          const coveredLookup = coverage === "covered" && provider.reverseGeocodeInExtract;
          const result = await runWithProviderHealth(ctx.providerHealth, integrationId, () =>
            coveredLookup ? coveredLookup(lat, lng, lang) : provider.reverseGeocode(lat, lng, lang),
          );
          if (result) return tagRecord(catalogue, result, integrationId);
          if (coveredLookup) return null;
        } catch (err) {
          failure = err;
          failed = true;
        }
      }
      if (failed) throw failure;
      return null;
    },
  };
}
