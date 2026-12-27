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
/** Forecast values start on a full local hour, and time zones differ by multiples of this. */
const VALUE_START_STEP_MS = 15 * 60_000;

function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/** Requests for equally many hours see the same forecast values while this is equal. */
function firstValueStart(windowStart: number): number {
  return Math.ceil(windowStart / VALUE_START_STEP_MS);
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
  conflicting: boolean;
  cache: AirQualityForecastResponse["meta"]["cache"];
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
    conflicting,
    cache,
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
    conflicting ||
    cache === "stale";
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
  const warnings = new Set<AirQualityWarningCode>();
  if (jurisdiction.resolution === "unresolved" || jurisdiction.resolution === "ambiguous")
    warnings.add("jurisdiction_unresolved");
  if (jurisdiction.requestHintMatched === false) warnings.add("jurisdiction_hint_mismatch");
  if (providersFailed.length > 0) warnings.add("partial_providers");
  if (providersPolicyExcluded.length > 0) warnings.add("policy_excluded");
  if (truncated || comparisonTruncated) warnings.add("quota_truncated");
  if (conflicting) warnings.add("duplicate_conflict");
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
      queryHash: query.queryHash,
      localStandardId: jurisdiction.localStandardId,
      localStandardRevision: initialStandard?.ok ? initialStandard.resolvedRevision : null,
      providersPolicyExcluded: preflight.providersPolicyExcluded,
      providerOrigins: preflight.providerOrigins,
    });
    const priorities = preflight.providerPriorities;
    const start = Date.parse(query.evaluatedAt);
    const end = start + query.hours * 60 * 60_000;
    const windowStart = new Date(start).toISOString();
    const windowEnd = new Date(end).toISOString();

    const inWindow = (item: AirQualityEvidence): boolean => {
      const valueStart = Date.parse(item.forecastFor ?? "");
      return Number.isFinite(valueStart) && valueStart >= start && valueStart < end;
    };
    /** This request's response from what an equal one gathered at another moment. */
    const regroup = (
      gathered: AirQualityForecastResponse,
      cache: AirQualityForecastResponse["meta"]["cache"],
      providersFailed = gathered.meta.providersFailed,
    ): AirQualityForecastResponse =>
      airQualityForecastResponseSchema.parse(
        buildForecastResponse({
          items: gathered.evidence.filter(inWindow),
          query,
          jurisdiction,
          priorities,
          windowStart,
          windowEnd,
          providersCandidate: gathered.meta.providersCandidate,
          providersServed: gathered.meta.providersServed,
          providersFailed,
          providersPolicyExcluded: gathered.meta.providersPolicyExcluded,
          truncated: gathered.meta.truncated,
          conflicting: gathered.meta.warnings.includes("duplicate_conflict"),
          cache,
        }),
      );

    const cached = await readCanonicalPointCache<AirQualityForecastResponse>(
      ctx.upstreamRuntime,
      key,
    );
    if (
      cached.state === "fresh" &&
      preflight.providersProbe.length === 0 &&
      preflight.providersUnhealthy.length === 0
    ) {
      const gathered = airQualityForecastResponseSchema.safeParse(cached.value);
      if (
        gathered.success &&
        firstValueStart(Date.parse(gathered.data.window.startAt)) === firstValueStart(start) &&
        !gathered.data.meta.providersFailed.some(({ code }) => code === "provider_unhealthy")
      ) {
        const response = regroup(gathered.data, "fresh");
        if (response.evidence.some((item) => item.freshness === "fresh")) return response;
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
      const deduplicated = deduplicateCanonicalEvidence(normalized.filter(inWindow));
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

      const build = (items: AirQualityEvidence[]): AirQualityForecastResponse =>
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
          conflicting: deduplicated.conflictingIds.length > 0,
          cache: "miss",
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
          const kept = regroup(stale.data, cached.state === "fresh" ? "fresh" : "stale", failed);
          if (kept.evidence.length > 0) return kept;
        }
      }
      if (parsed.evidence.length > 0)
        await writeCanonicalPointCache(ctx.upstreamRuntime, key, parsed);
      return parsed;
    };

    const canCoalesce =
      preflight.providersProbe.length === 0 && preflight.providersRunnable.length > 0;
    if (canCoalesce) {
      const gathered = await inFlight.run(
        JSON.stringify([key, firstValueStart(start), preflight.providersUnhealthy]),
        () => fetchLive(undefined),
        signal,
      );
      return gathered.window.startAt === windowStart
        ? gathered
        : regroup(gathered, gathered.meta.cache);
    }
    return fetchLive(signal);
  };
}
