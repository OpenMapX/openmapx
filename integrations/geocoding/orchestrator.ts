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
import { managedGeocoder, outageSearch } from "./cache-identity.js";

/**
 * Selected entries already warned about, per context. A reload builds new
 * contexts, so each reload warns once about each entry it cannot serve.
 */
const warnedEntries = new WeakMap<HostIntegrationContext, Set<string>>();

// Only built-ins importing the managed OSM extract opt in. Their reverse
// method must distinguish a genuine miss from an upstream failure.
type Geocoder = GeocodingProvider & {
  /** The built-in adapter binds a request to one approved destination policy. */
  readonly runSearchRequest?: <T>(
    run: (provider: GeocodingProvider) => Promise<T>,
    signal?: AbortSignal,
    purpose?: "manual" | "outage",
    current?: () => void,
  ) => Promise<T>;
  readonly reverseGeocodeInExtract?: GeocodingProvider["reverseGeocode"];
};

interface SearchRequest {
  signal?: AbortSignal;
  online?: boolean;
  current: () => void;
}

/** Only listed integrations are eligible. Bind hosted access to this operation. */
function selectedChain(
  ctx: HostIntegrationContext,
  request?: SearchRequest,
): OrderedProvider<Geocoder>[] {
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
  const primary = ctx.getProviderOrder("geocoding")[0];
  if (!primary || chain[0]?.integrationId !== primary)
    throw new Error("Primary geocoder unavailable");
  if (
    request?.online &&
    (primary !== "geocoding-photon" ||
      !managedGeocoder(ctx, primary) ||
      !chain[0]?.provider.runSearchRequest)
  )
    throw new Error("Online search unavailable");
  if (request && primary === "geocoding-photon" && chain[0]?.provider.runSearchRequest) {
    const entry = chain[0];
    const purpose = request.online ? "manual" : outageSearch(ctx) ? "outage" : undefined;
    const run = chain[0].provider.runSearchRequest;
    const provider: GeocodingProvider = {
      geocode: (...args) =>
        run((p) => p.geocode(...args), request.signal, purpose, request.current),
      autocomplete: (...args) =>
        run((p) => p.autocomplete(...args), request.signal, purpose, request.current),
      reverseGeocode: (...args) =>
        run((p) => p.reverseGeocode(...args), request.signal, purpose, request.current),
    };
    const bound = { ...entry, provider };
    if (purpose) return [bound];
    chain[0] = bound;
  }
  if (!managedGeocoder(ctx, primary)) return chain.slice(0, 1);
  return chain.filter(({ integrationId }) => managedGeocoder(ctx, integrationId));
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

function canRetryLocally(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { status, code } = error as Error & { status?: number; code?: string };
  return (
    (status !== undefined && status >= 500) ||
    error.name === "TimeoutError" ||
    ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH"].includes(code ?? "")
  );
}

/** Follow the selected local order. A remote primary owns the whole request. */
export function getGeocodingProvider(
  ctx: HostIntegrationContext,
  excluded?: ReadonlySet<string>,
  request?: SearchRequest,
): GeocodingProvider {
  return {
    async geocode(query, lang, proximity) {
      const chain = selectedChain(ctx, request);
      let failure: unknown;
      let failed = false;
      for (const { provider, integrationId } of chain) {
        if (excluded?.has(integrationId)) throw new Error("Geocoder blocked");
        try {
          const catalogue = captureIntegrationContributorCatalogue(ctx, "geocoding");
          const results = await runWithProviderHealth(ctx.providerHealth, integrationId, () =>
            provider.geocode(query, lang, proximity),
          );
          if (results.length > 0) return tagProvider(catalogue, results, integrationId);
        } catch (err) {
          if (!canRetryLocally(err)) throw err;
          failure = err;
          failed = true;
        }
      }
      if (failed) throw failure;
      return [];
    },
    async autocomplete(query, lang, bias, context) {
      const chain = selectedChain(ctx, request);
      let failure: unknown;
      let failed = false;
      for (const { provider, integrationId } of chain) {
        if (excluded?.has(integrationId)) throw new Error("Geocoder blocked");
        context?.signal.throwIfAborted();

        try {
          const catalogue = captureIntegrationContributorCatalogue(ctx, "geocoding");
          const results = await runWithProviderHealth(ctx.providerHealth, integrationId, () =>
            provider.autocomplete(query, lang, bias, context),
          );
          context?.signal.throwIfAborted();
          if (results.length > 0) return tagProvider(catalogue, results, integrationId);
        } catch (err) {
          if (!canRetryLocally(err)) throw err;
          failure = err;
          failed = true;
        }
      }
      if (failed) throw failure;
      return [];
    },
    async reverseGeocode(lat, lng, lang) {
      return prepareReverseLookup(ctx, lat, lng, lang, excluded, request).run();
    },
  };
}

/** Decide eligibility and cache policy against the same extract snapshot. */
export function prepareReverseLookup(
  ctx: HostIntegrationContext,
  lat: number,
  lng: number,
  lang?: string,
  excluded?: ReadonlySet<string>,
  request?: SearchRequest,
) {
  const extract = getOsmQueryEngineState().extractCoverage;
  let failure: unknown;
  let failed = false;
  const chain = orderByCoverage(
    selectedChain(ctx, request),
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
        if (excluded?.has(integrationId)) throw new Error("Geocoder blocked");
        try {
          const catalogue = captureIntegrationContributorCatalogue(ctx, "geocoding");
          const coveredLookup = coverage === "covered" && provider.reverseGeocodeInExtract;
          const result = await runWithProviderHealth(ctx.providerHealth, integrationId, () =>
            coveredLookup ? coveredLookup(lat, lng, lang) : provider.reverseGeocode(lat, lng, lang),
          );
          if (result) return tagRecord(catalogue, result, integrationId);
          if (coveredLookup) return null;
        } catch (err) {
          if (!canRetryLocally(err)) throw err;
          failure = err;
          failed = true;
        }
      }
      if (failed) throw failure;
      if (chain.every((entry) => entry.partial)) throw new Error("Outside geocoder coverage");
      return null;
    },
  };
}
