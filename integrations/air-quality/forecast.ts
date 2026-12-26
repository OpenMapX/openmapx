import {
  type AirQualityEvidence,
  type AirQualityForecastResponse,
  type AirQualityProviderFailureCode,
  type AirQualityWarningCode,
  airQualityForecastResponseSchema,
  groupForecastEvidence,
  registerBuiltinStandardAdapters,
  resolveStandard,
  selectAirQuality,
} from "@openmapx/air-quality";
import type {
  ForecastAirQualityQuery,
  HostIntegrationContext,
} from "@openmapx/integration-framework";

import {
  canonicalPointCacheKey,
  createSingleflight,
  readCanonicalPointCache,
  writeCanonicalPointCache,
} from "./cache-policy.js";
import { deduplicateCanonicalEvidence, NormalizedResponseTooLargeError } from "./current.js";
import { resolvePointJurisdiction } from "./jurisdiction.js";
import { normalizeProviderEvidence, ProviderNormalizationError } from "./normalize.js";
import { createAirQualityOrchestrator } from "./orchestrator.js";
import type { ParsedPointQuery } from "./query.js";

const MAX_FORECAST_EVIDENCE = 1_024;
const MAX_RESPONSE_BYTES = 2 * 1_024 * 1_024;

function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

function compact(selected: ReturnType<typeof selectAirQuality>) {
  return { reasons: selected.reasons, rejected: selected.rejected.slice(0, 1_024) };
}

function buildForecastResponse(input: {
  items: AirQualityEvidence[];
  query: ParsedPointQuery & { hours: number };
  jurisdiction: ReturnType<typeof resolvePointJurisdiction>;
  priorities: Readonly<Record<string, number>>;
  windowStart: string;
  windowEnd: string;
  providersCandidate: string[];
  providersServed: string[];
  providersFailed: Array<{ providerId: string; code: AirQualityProviderFailureCode }>;
  providersPolicyExcluded: string[];
  truncated: boolean;
  conflictingIds: readonly string[];
  cache: "miss" | "fresh" | "stale";
  extraWarnings?: readonly AirQualityWarningCode[];
}): AirQualityForecastResponse {
  const {
    items,
    query,
    jurisdiction,
    priorities,
    windowStart,
    windowEnd,
    providersCandidate,
    providersServed,
    providersFailed,
    providersPolicyExcluded,
    truncated,
    conflictingIds,
    cache,
    extraWarnings = [],
  } = input;
  const grouped = groupForecastEvidence({
    windowStart,
    windowEnd,
    evidence: items,
    selectFrame: (frameAt, frameEvidence) => {
      const resolved = jurisdiction.localStandardId
        ? resolveStandard(jurisdiction.localStandardId, frameAt)
        : null;
      return selectAirQuality({
        evidence: frameEvidence,
        localStandardId: jurisdiction.localStandardId,
        localStandardRevision: resolved?.ok ? resolved.resolvedRevision : null,
        targetAt: frameAt,
        providerPriorities: priorities,
        allowStale: true,
      });
    },
  });
  const globallyDegraded =
    providersFailed.length > 0 ||
    providersPolicyExcluded.length > 0 ||
    truncated ||
    conflictingIds.length > 0 ||
    cache === "stale" ||
    extraWarnings.length > 0;
  let comparisonTruncated = false;
  const frames = grouped.frames.map((frame) => {
    const primaryEvidence = items.find(
      ({ observationId }) => observationId === frame.selection.primaryEvidenceId,
    );
    const comparisonAll = query.comparisonStandard
      ? frame.evidenceIds.flatMap((evidenceId) => {
          const item = items.find(({ observationId }) => observationId === evidenceId);
          return (
            item?.indices
              .filter(({ standardId }) => standardId === query.comparisonStandard)
              .map(({ indexId }) => ({ evidenceId, indexId })) ?? []
          );
        })
      : [];
    if (comparisonAll.length > 32) comparisonTruncated = true;
    const comparison = comparisonAll.slice(0, 32);
    const unavailable = frame.evidenceIds.length === 0;
    const partial =
      !unavailable &&
      (frame.selection.primaryEvidenceId === null ||
        globallyDegraded ||
        primaryEvidence?.freshness === "stale" ||
        comparisonTruncated ||
        (query.comparisonStandard !== undefined && comparison.length === 0));
    return {
      frameAt: frame.frameAt,
      status: unavailable
        ? ("unavailable" as const)
        : partial
          ? ("partial" as const)
          : ("ok" as const),
      evidenceIds: frame.evidenceIds,
      primary:
        frame.selection.primaryEvidenceId === null
          ? null
          : {
              evidenceId: frame.selection.primaryEvidenceId,
              indexId: frame.selection.primaryIndexId,
            },
      comparison,
      selection: compact(frame.selection),
    };
  });
  const warnings = new Set<AirQualityWarningCode>(extraWarnings);
  if (jurisdiction.resolution === "unresolved" || jurisdiction.resolution === "ambiguous")
    warnings.add("jurisdiction_unresolved");
  if (jurisdiction.requestHintMatched === false) warnings.add("jurisdiction_hint_mismatch");
  if (providersFailed.length > 0) warnings.add("partial_providers");
  if (providersPolicyExcluded.length > 0) warnings.add("policy_excluded");
  if (truncated || comparisonTruncated) warnings.add("quota_truncated");
  if (conflictingIds.length > 0) warnings.add("duplicate_conflict");
  if (query.comparisonStandard && frames.some(({ comparison }) => comparison.length === 0))
    warnings.add("comparison_unavailable");
  if (cache === "stale") warnings.add("stale_cache");
  const hasAvailable = frames.some(({ status }) => status !== "unavailable");
  const overallPartial =
    frames.some(({ status }) => status !== "ok") || globallyDegraded || comparisonTruncated;
  return {
    status: !hasAvailable ? "unavailable" : overallPartial ? "partial" : "ok",
    jurisdiction,
    window: { startAt: windowStart, endAt: windowEnd, requestedHours: query.hours },
    comparisonStandardId: query.comparisonStandard ?? null,
    evidence: grouped.evidence,
    series: grouped.series,
    frames,
    meta: {
      generatedAt: new Date().toISOString(),
      cache,
      providersCandidate,
      providersServed,
      providersFailed,
      providersPolicyExcluded,
      truncated,
      warnings: [...warnings].sort(),
    },
  };
}

export function createForecastService(ctx: HostIntegrationContext) {
  const orchestrator = createAirQualityOrchestrator(ctx);
  const inFlight = createSingleflight<AirQualityForecastResponse>();

  return async function forecast(
    query: ParsedPointQuery & { hours: number },
    signal?: AbortSignal,
  ): Promise<AirQualityForecastResponse> {
    registerBuiltinStandardAdapters();
    const point: ForecastAirQualityQuery = {
      latitude: query.latitude,
      longitude: query.longitude,
      evaluatedAt: query.evaluatedAt,
      hours: query.hours,
      ...(query.countryCode ? { countryCode: query.countryCode } : {}),
      ...(query.subdivisionCode ? { subdivisionCode: query.subdivisionCode } : {}),
      ...(query.comparisonStandard ? { comparisonStandard: query.comparisonStandard } : {}),
    };
    const jurisdiction = resolvePointJurisdiction(query);
    const initialStandard = jurisdiction.localStandardId
      ? resolveStandard(jurisdiction.localStandardId, query.evaluatedAt)
      : null;
    const preflight = await orchestrator.preflight("forecast", point);
    const key = canonicalPointCacheKey({
      mode: "forecast",
      latitude: query.latitude,
      longitude: query.longitude,
      hours: query.hours,
      localStandardId: jurisdiction.localStandardId,
      localStandardRevision: initialStandard?.ok ? initialStandard.resolvedRevision : null,
      comparisonStandardId: query.comparisonStandard ?? null,
      queryBinding: query.queryHash,
      providersCandidate: preflight.providersCandidate,
      providersPolicyExcluded: preflight.providersPolicyExcluded,
      providerPriorities: preflight.providerPriorities,
    });
    const priorities = preflight.providerPriorities;
    const start = Date.parse(query.evaluatedAt);
    const end = start + query.hours * 60 * 60_000;
    const windowStart = new Date(start).toISOString();
    const windowEnd = new Date(end).toISOString();

    const cached = await readCanonicalPointCache<AirQualityForecastResponse>(
      ctx.upstreamRuntime,
      key,
    );
    if (
      cached.state === "fresh" &&
      preflight.providersProbe.length === 0 &&
      preflight.providersUnhealthy.length === 0
    ) {
      const parsedCached = airQualityForecastResponseSchema.safeParse(cached.value);
      if (parsedCached.success) {
        const cachedEvidence = parsedCached.data.evidence.filter((item) => {
          const frame = Date.parse(item.forecastFor ?? "");
          return Number.isFinite(frame) && frame >= start && frame < end;
        });
        if (
          cachedEvidence.length > 0 &&
          cachedEvidence.some((item) => item.freshness === "fresh")
        ) {
          const refreshed = buildForecastResponse({
            items: cachedEvidence,
            query,
            jurisdiction,
            priorities,
            windowStart,
            windowEnd,
            providersCandidate: preflight.providersCandidate,
            providersServed: parsedCached.data.meta.providersServed,
            providersFailed: parsedCached.data.meta.providersFailed,
            providersPolicyExcluded: preflight.providersPolicyExcluded,
            truncated: parsedCached.data.meta.truncated,
            conflictingIds: [],
            cache: "fresh",
            extraWarnings: parsedCached.data.meta.warnings.filter(
              (warning) => warning !== "stale_cache",
            ),
          });
          return airQualityForecastResponseSchema.parse(refreshed);
        }
      }
    }

    const fetchLive = async (fetchSignal?: AbortSignal): Promise<AirQualityForecastResponse> => {
      const orchestration = await orchestrator.forecast(point, fetchSignal, preflight);
      const normalized: AirQualityEvidence[] = [];
      const normalizationFailures: Array<{
        providerId: string;
        code: "invalid_schema" | "invalid_time";
      }> = [];
      for (const result of orchestration.results) {
        for (const value of result.evidence) {
          const targetAt =
            value &&
            typeof value === "object" &&
            "forecastFor" in value &&
            typeof value.forecastFor === "string"
              ? value.forecastFor
              : query.evaluatedAt;
          try {
            normalized.push(
              normalizeProviderEvidence(value, {
                targetAt,
                mode: "forecast",
                localStandardId: jurisdiction.localStandardId,
                comparisonStandardId: query.comparisonStandard ?? null,
                subdivisionCode: jurisdiction.subdivisionCode,
              }).evidence,
            );
          } catch (error) {
            normalizationFailures.push({
              providerId: result.provider.id,
              code:
                error instanceof ProviderNormalizationError && error.reason === "invalid_time"
                  ? "invalid_time"
                  : "invalid_schema",
            });
          }
        }
      }
      const inWindowNormalized = normalized.filter((item) => {
        const frame = Date.parse(item.forecastFor ?? "");
        return Number.isFinite(frame) && frame >= start && frame < end;
      });
      const deduplicated = deduplicateCanonicalEvidence(inWindowNormalized);
      let evidence = deduplicated.evidence
        .sort(
          (left, right) =>
            (left.forecastFor ?? "").localeCompare(right.forecastFor ?? "") ||
            (priorities[left.providerId] ?? Number.MAX_SAFE_INTEGER) -
              (priorities[right.providerId] ?? Number.MAX_SAFE_INTEGER) ||
            left.observationId.localeCompare(right.observationId),
        )
        .slice(0, MAX_FORECAST_EVIDENCE);
      let truncated =
        orchestration.diagnostics.truncated || deduplicated.evidence.length > MAX_FORECAST_EVIDENCE;
      const failed = [...orchestration.diagnostics.providersFailed, ...normalizationFailures].sort(
        (a, b) => a.providerId.localeCompare(b.providerId),
      );

      const build = (
        items: AirQualityEvidence[],
        cache: "miss" | "fresh" | "stale" = "miss",
        extraWarnings: readonly AirQualityWarningCode[] = [],
      ): AirQualityForecastResponse =>
        buildForecastResponse({
          items,
          query,
          jurisdiction,
          priorities,
          windowStart,
          windowEnd,
          providersCandidate: orchestration.diagnostics.providersCandidate,
          providersServed: orchestration.diagnostics.providersServed,
          providersFailed: failed,
          providersPolicyExcluded: orchestration.diagnostics.providersPolicyExcluded,
          truncated,
          conflictingIds: deduplicated.conflictingIds,
          cache,
          extraWarnings,
        });

      let response = build(evidence);
      while (evidence.length > 1 && bytes(response) > MAX_RESPONSE_BYTES) {
        evidence = evidence.slice(0, -1);
        truncated = true;
        response = build(evidence);
      }
      if (bytes(response) > MAX_RESPONSE_BYTES) throw new NormalizedResponseTooLargeError();
      const parsed = airQualityForecastResponseSchema.parse(response);
      if (normalized.length === 0 && failed.length > 0 && cached.state !== "miss") {
        const stale = airQualityForecastResponseSchema.safeParse(cached.value);
        if (stale.success) {
          const cachedEvidence = stale.data.evidence.filter((item) => {
            const frame = Date.parse(item.forecastFor ?? "");
            return Number.isFinite(frame) && frame >= start && frame < end;
          });
          if (cachedEvidence.length === 0) return parsed;
          const cacheState = cached.state === "fresh" ? "fresh" : "stale";
          const regrouped = build(cachedEvidence, cacheState, [
            ...(cacheState === "stale" ? (["stale_cache"] as const) : []),
            "partial_providers",
          ]);
          return {
            ...regrouped,
            status: regrouped.status === "unavailable" ? "unavailable" : "partial",
          };
        }
      }
      if (parsed.evidence.length > 0)
        await writeCanonicalPointCache(ctx.upstreamRuntime, key, parsed);
      return parsed;
    };

    const canCoalesce =
      preflight.providersProbe.length === 0 &&
      preflight.providersUnhealthy.length === 0 &&
      preflight.providersRunnable.length > 0;
    if (canCoalesce) {
      return inFlight.run(key, () => fetchLive(undefined), signal);
    }
    return fetchLive(signal);
  };
}
