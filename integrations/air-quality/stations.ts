import { createHash } from "node:crypto";

import {
  type AirQualityEvidence,
  type AirQualityStationFeature,
  type AirQualityStationsResponse,
  airQualityStationsResponseSchema,
  convertConcentration,
  type Pollutant,
} from "@openmapx/air-quality";
import { airQualityCredits } from "@openmapx/air-quality/attribution";
import type { HostIntegrationContext, StationViewportQuery } from "@openmapx/integration-framework";

import { resolvePointJurisdiction } from "./jurisdiction.js";
import { normalizeProviderEvidence } from "./normalize.js";
import { createAirQualityOrchestrator } from "./orchestrator.js";
import { discoverAirQualityProviders } from "./providers.js";
import type { ParsedStationQuery } from "./query.js";
import {
  createStationSnapshot,
  encodeStationCursor,
  policyFingerprint,
  readStationSnapshot,
  type StationSnapshot,
} from "./station-snapshot.js";

const MAX_RESPONSE_BYTES = 2 * 1_024 * 1_024;

function stationId(item: AirQualityEvidence): string {
  const digest = createHash("sha256")
    .update("openmapx-air-quality-station-v1\0")
    .update(item.providerId)
    .update("\0")
    .update(item.spatial.id)
    .digest("base64url");
  return `stn_1_${digest}`;
}

export function webMercatorCell(
  longitude: number,
  latitude: number,
  west: number,
  east: number,
  zoom: number,
): string {
  const gridZoom = Math.max(0, Math.min(26, Math.floor(zoom) + 4));
  const scale = 2 ** gridZoom;
  const unwrappedLongitude = west > east && longitude < west ? longitude + 360 : longitude;
  const unwrappedWestOffset = west > east && unwrappedLongitude > 180 ? 360 : 0;
  const x =
    Math.floor(((unwrappedLongitude + 180 - unwrappedWestOffset) / 360) * scale) +
    Math.floor(unwrappedWestOffset / 360) * scale;
  const clamped = Math.max(-85.05112878, Math.min(85.05112878, latitude));
  const radians = (clamped * Math.PI) / 180;
  const y = Math.floor(((1 - Math.asinh(Math.tan(radians)) / Math.PI) / 2) * scale);
  return `${gridZoom}/${x}/${y}`;
}

function evidenceTime(item: AirQualityEvidence): number {
  return Date.parse(item.observedAt ?? item.publishedAt ?? "") || 0;
}

function freshnessRank(freshness: AirQualityEvidence["freshness"]): number {
  return freshness === "fresh" ? 0 : freshness === "stale" ? 1 : 2;
}

function stationClassRank(stationClass: AirQualityEvidence["spatial"]["stationClass"]): number {
  return stationClass === "reference"
    ? 0
    : stationClass === "regulatory"
      ? 1
      : stationClass === "indicative"
        ? 2
        : stationClass === "low-cost"
          ? 3
          : 4;
}

function basisRank(basis: AirQualityEvidence["basis"]): number {
  return basis === "ground" ? 0 : basis === "hybrid" ? 1 : 2;
}

interface RankedStationCell {
  item: AirQualityEvidence;
  freshnessRank: number;
  classRank: number;
  mobileRank: number;
  basisRank: number;
  priority: number;
  time: number | undefined;
}

function replaceIfBetterStation(
  item: AirQualityEvidence,
  priority: number,
  prior: RankedStationCell,
): void {
  const fRank = freshnessRank(item.freshness);
  if (fRank !== prior.freshnessRank) {
    if (fRank < prior.freshnessRank) {
      prior.item = item;
      prior.freshnessRank = fRank;
      prior.classRank = stationClassRank(item.spatial.stationClass);
      prior.mobileRank = item.spatial.mobile === true ? 1 : 0;
      prior.basisRank = basisRank(item.basis);
      prior.priority = priority;
      prior.time = undefined;
    }
    return;
  }
  const cRank = stationClassRank(item.spatial.stationClass);
  if (cRank !== prior.classRank) {
    if (cRank < prior.classRank) {
      prior.item = item;
      prior.classRank = cRank;
      prior.mobileRank = item.spatial.mobile === true ? 1 : 0;
      prior.basisRank = basisRank(item.basis);
      prior.priority = priority;
      prior.time = undefined;
    }
    return;
  }
  const mRank = item.spatial.mobile === true ? 1 : 0;
  if (mRank !== prior.mobileRank) {
    if (mRank < prior.mobileRank) {
      prior.item = item;
      prior.mobileRank = mRank;
      prior.basisRank = basisRank(item.basis);
      prior.priority = priority;
      prior.time = undefined;
    }
    return;
  }
  const bRank = basisRank(item.basis);
  if (bRank !== prior.basisRank) {
    if (bRank < prior.basisRank) {
      prior.item = item;
      prior.basisRank = bRank;
      prior.priority = priority;
      prior.time = undefined;
    }
    return;
  }
  const itemTime = evidenceTime(item);
  if (prior.time === undefined) prior.time = evidenceTime(prior.item);
  const priorTime = prior.time;
  if (itemTime !== priorTime) {
    if (itemTime > priorTime) {
      prior.item = item;
      prior.priority = priority;
      prior.time = itemTime;
    }
    return;
  }
  if (priority !== prior.priority) {
    if (priority < prior.priority) {
      prior.item = item;
      prior.priority = priority;
      prior.time = itemTime;
    }
    return;
  }
  if (item.observationId.localeCompare(prior.item.observationId) < 0) {
    prior.item = item;
    prior.priority = priority;
    prior.time = itemTime;
  }
}

function toFeature(
  item: AirQualityEvidence,
  pollutant: Pollutant,
): AirQualityStationFeature | null {
  const coordinates = item.spatial.coordinates;
  const summary = item.pollutants.find((candidate) => candidate.pollutant === pollutant);
  if (!coordinates || !summary || item.observedAt === null) return null;
  const mapValue = convertConcentration(summary.value, summary.unit, "ug/m3");
  if (mapValue === null) return null;
  const localIndex = item.indices.find(({ standardId }) => standardId !== null) ?? null;
  const id = stationId(item);
  return {
    type: "Feature",
    id,
    geometry: { type: "Point", coordinates },
    properties: {
      stationId: id,
      name: item.spatial.name,
      pollutant,
      value: mapValue,
      unit: "ug/m3",
      intervalStart: summary.intervalStart,
      intervalEnd: summary.intervalEnd,
      freshness: item.freshness,
      qualityStatus: item.qualityStatus,
      observedAt: item.observedAt,
      stationClass: item.spatial.stationClass,
      mobile: item.spatial.mobile,
      completenessPercent: summary.completenessPercent,
      estimated: summary.estimated,
      gapFilled: summary.gapFilled,
      owner: item.sources.find(({ owner }) => owner !== null)?.owner ?? null,
      providerId: item.providerId,
      sourceIds: item.sourceIds,
      // The marker and its popup display a concentration, never the optional index.
      contributors: airQualityCredits([item], false),
      localIndex:
        localIndex?.standardId === null || localIndex === null
          ? null
          : {
              indexId: localIndex.indexId,
              standardId: localIndex.standardId,
              value: localIndex.value,
              displayValue: localIndex.displayValue,
              categoryId: localIndex.categoryId,
            },
    },
  };
}

function pageResponse(
  ctx: HostIntegrationContext,
  input: {
    snapshotId: string;
    snapshot: StationSnapshot;
    offset: number;
    limit: number;
  },
): AirQualityStationsResponse {
  const initialFeatures = input.snapshot.features.slice(input.offset, input.offset + input.limit);
  const build = (items: AirQualityStationFeature[]): AirQualityStationsResponse => {
    const actualNextOffset = input.offset + items.length;
    const hasMore = actualNextOffset < input.snapshot.features.length;
    return {
      type: "FeatureCollection",
      features: items,
      nextCursor: hasMore
        ? encodeStationCursor(ctx, {
            snapshotId: input.snapshotId,
            queryHash: input.snapshot.queryHash,
            offset: actualNextOffset,
          })
        : null,
      meta: {
        generatedAt: new Date().toISOString(),
        cache: input.offset === 0 ? "miss" : "fresh",
        providersCandidate: input.snapshot.diagnostics.providersCandidate,
        providersServed: input.snapshot.diagnostics.providersServed,
        providersFailed: input.snapshot.diagnostics
          .providersFailed as AirQualityStationsResponse["meta"]["providersFailed"],
        providersPolicyExcluded: input.snapshot.diagnostics.providersPolicyExcluded,
        truncated:
          input.snapshot.diagnostics.truncated ||
          items.length < Math.min(input.limit, input.snapshot.features.length - input.offset),
        warnings: input.snapshot.diagnostics.warnings,
        candidateCount: input.snapshot.diagnostics.candidateCount,
        servedCount: items.length,
        skippedCount: input.snapshot.diagnostics.skippedCount,
      },
    };
  };
  let response = build(initialFeatures);
  if (
    initialFeatures.length > 0 &&
    Buffer.byteLength(JSON.stringify(response)) > MAX_RESPONSE_BYTES
  ) {
    let low = 0;
    let high = initialFeatures.length - 1;
    let bestCount = 0;
    let firstKnownOver = initialFeatures.length;
    let bestResponse: AirQualityStationsResponse | null = null;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      const candidate = build(initialFeatures.slice(0, mid));
      if (Buffer.byteLength(JSON.stringify(candidate)) <= MAX_RESPONSE_BYTES) {
        bestCount = mid;
        bestResponse = candidate;
        low = mid + 1;
      } else {
        firstKnownOver = mid;
        high = mid - 1;
      }
    }
    if (bestResponse === null) {
      response = build([]);
    } else {
      response = bestResponse;
      while (bestCount + 1 < firstKnownOver) {
        const nextCandidate = build(initialFeatures.slice(0, bestCount + 1));
        if (Buffer.byteLength(JSON.stringify(nextCandidate)) > MAX_RESPONSE_BYTES) break;
        bestCount += 1;
        response = nextCandidate;
      }
    }
  }
  return airQualityStationsResponseSchema.parse(response);
}

export function createStationsService(ctx: HostIntegrationContext) {
  const orchestrator = createAirQualityOrchestrator(ctx);

  return async function stations(
    query: ParsedStationQuery,
    signal?: AbortSignal,
  ): Promise<AirQualityStationsResponse> {
    const providerQuery: StationViewportQuery = {
      south: query.south,
      west: query.west,
      north: query.north,
      east: query.east,
      zoom: query.zoom,
      pollutant: query.pollutant,
      limit: 2_000,
    };
    const policyCandidates = discoverAirQualityProviders(ctx).filter(({ provider }) =>
      provider.capabilities.has("stations"),
    );
    const disallowed = (await ctx.getDisallowedSourceIds?.()) ?? new Set<string>();
    const policyExcluded = policyCandidates
      .filter(({ provider }) => provider.sourceIds.some((sourceId) => disallowed.has(sourceId)))
      .map(({ provider }) => provider.id)
      .sort();
    const fingerprint = policyFingerprint({
      candidates: policyCandidates.map(({ provider }) => provider.id),
      excluded: policyExcluded,
    });
    if (query.cursor) {
      const restored = await readStationSnapshot(ctx, query.cursor, query.queryHash, disallowed);
      return pageResponse(ctx, { ...restored, limit: query.limit });
    }

    const preflight = await orchestrator.preflight("stations");

    const orchestration = await orchestrator.stations(providerQuery, signal, preflight);
    const priorities = new Map<string, number>(
      orchestration.results.map(({ provider }) => [provider.id, provider.priority]),
    );
    const candidates: AirQualityEvidence[] = [];
    let invalidCount = 0;
    const evaluatedAt = new Date().toISOString();
    for (const result of orchestration.results) {
      for (const raw of result.page.evidence) {
        const coordinates = raw.spatial.coordinates;
        if (!coordinates) {
          invalidCount += 1;
          continue;
        }
        const jurisdiction = resolvePointJurisdiction({
          latitude: coordinates[1],
          longitude: coordinates[0],
          evaluatedAt,
        });
        try {
          candidates.push(
            normalizeProviderEvidence(raw, {
              targetAt: evaluatedAt,
              mode: "current",
              localStandardId: jurisdiction.localStandardId,
              comparisonStandardId: null,
              subdivisionCode: jurisdiction.subdivisionCode,
            }).evidence,
          );
        } catch {
          invalidCount += 1;
        }
      }
    }
    const cells = new Map<string, RankedStationCell>();
    for (const item of candidates) {
      const coordinates = item.spatial.coordinates;
      if (!coordinates || !item.pollutants.some(({ pollutant }) => pollutant === query.pollutant))
        continue;
      const cell = webMercatorCell(
        coordinates[0],
        coordinates[1],
        query.west,
        query.east,
        query.zoom,
      );
      const priority = priorities.get(item.providerId) ?? Number.MAX_SAFE_INTEGER;
      const prior = cells.get(cell);
      if (prior === undefined) {
        cells.set(cell, {
          item,
          freshnessRank: freshnessRank(item.freshness),
          classRank: stationClassRank(item.spatial.stationClass),
          mobileRank: item.spatial.mobile === true ? 1 : 0,
          basisRank: basisRank(item.basis),
          priority,
          time: undefined,
        });
        continue;
      }
      replaceIfBetterStation(item, priority, prior);
    }
    const features: AirQualityStationFeature[] = [];
    for (const entry of cells.values()) {
      const feature = toFeature(entry.item, query.pollutant);
      if (feature !== null) features.push(feature);
    }
    features.sort((left, right) => left.id.localeCompare(right.id));
    const warnings = new Set<AirQualityStationsResponse["meta"]["warnings"][number]>();
    if (orchestration.diagnostics.providersFailed.length > 0) warnings.add("partial_providers");
    if (orchestration.diagnostics.providersPolicyExcluded.length > 0)
      warnings.add("policy_excluded");
    if (orchestration.diagnostics.truncated || features.length > 2_000)
      warnings.add("quota_truncated");
    if (features.some(({ properties }) => properties.freshness === "stale"))
      warnings.add("stale_evidence");
    const created = await createStationSnapshot(ctx, {
      queryHash: query.queryHash,
      policyFingerprint: fingerprint,
      features,
      diagnostics: {
        providersCandidate: orchestration.diagnostics.providersCandidate,
        providersServed: orchestration.diagnostics.providersServed,
        providersFailed: orchestration.diagnostics.providersFailed,
        providersPolicyExcluded: orchestration.diagnostics.providersPolicyExcluded,
        truncated: orchestration.diagnostics.truncated,
        warnings: [...warnings].sort(),
        candidateCount: orchestration.results.reduce(
          (sum, { page }) => sum + page.diagnostics.candidateCount,
          0,
        ),
        skippedCount:
          invalidCount +
          orchestration.results.reduce((sum, { page }) => sum + page.diagnostics.skippedCount, 0) +
          Math.max(0, candidates.length - features.length),
      },
    });
    return pageResponse(ctx, {
      snapshotId: created.snapshotId,
      snapshot: created.snapshot,
      offset: 0,
      limit: query.limit,
    });
  };
}
