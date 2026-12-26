import { randomUUID } from "node:crypto";
import {
  assessUsageRights,
  type CapabilityCandidate,
  type CapabilityResult,
  type CapabilityStatus,
  COVERAGE_DOMAINS,
  type CoverageDomain,
  type CoverageDomainOperationId,
  type CoverageReasonCode,
  type CoverageRegion,
  type CoverageRegionsResponse,
  type CoverageReport,
  type CoverageSourceDetail,
  type CoverageSourceRow,
  evaluateCapabilityCandidates,
  type FreshnessStatus,
  isValidWgs84Bounds,
  type RightsAssessmentSummary,
  type RightsEvidence,
  type RuntimeEvidence,
  type RuntimeStatus,
  relateRegions,
  type StreamEvidence,
  type UsageAssessment,
  type Wgs84Bounds,
} from "@openmapx/core/coverage";
import type { LoadedIntegration } from "@openmapx/integration-framework";
import type { IntegrationHealthSnapshot } from "../integration-health.js";
import {
  COVERAGE_OPERATION_LABELS,
  type CoverageCatalog,
  type CoverageProviderDescriptor,
  OPERATION_DEFINITIONS,
} from "./catalog.js";
import {
  type CoverageCollection,
  CoverageCollectionUnavailableError,
  type CoverageCollectorOptions,
  collectCoverageData,
  freshenStreamWithDeadline,
  freshnessUsable,
  isUnassigned,
  type RuntimeLookupIndexes,
  runtimeForProvider,
  streamSourceRights,
} from "./collect.js";

const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 100;
const MAX_OFFSET = 10_000_000;
const REVISION_TTL_MS = 30_000;
const MAX_REVISIONS = 4;
const PASSIVE_HEALTH_MAX_AGE_MS = 300_000;
export const COVERAGE_REPORT_DEADLINE_MS = 5_000;

export interface CoverageReportQuery {
  regionId: string;
  snapshotId?: string;
  domain?: CoverageDomain;
  attention?: boolean;
  enabled?: boolean;
  assessment?: UsageAssessment;
  offset?: number;
  limit?: number;
}

export interface CoverageRegionsQuery {
  snapshotId?: string;
  search?: string;
  offset?: number;
  limit?: number;
}

export interface CoverageSourceQuery {
  key: string;
  regionId: string;
  snapshotId?: string;
  assessment?: UsageAssessment;
}

export class CoverageHttpError extends Error {
  constructor(
    readonly statusCode: 400 | 404 | 409 | 503,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CoverageHttpError";
  }
}

interface CoverageRevision {
  snapshotId: string;
  filterKey: string;
  collected: CoverageCollection;
  createdAt: number;
  expiresAt: number;
  attentionMembership?: Map<string, string>;
}

interface RevisionOptions {
  snapshotId?: string;
  filterKey: string;
  membershipKey?: (collection: CoverageCollection) => string;
}

export interface CoverageServiceOptions extends CoverageCollectorOptions {
  collector?: (options: CoverageCollectorOptions) => Promise<CoverageCollection>;
  now?: () => Date;
}

/** The operations a place provider serves from live readings rather than its places. */
const LIVE_OPERATIONS: ReadonlySet<CoverageDomainOperationId> = new Set([
  "ev.charger-availability",
  "parking.occupancy",
  "fuel.prices",
  "cameras.images",
]);

// Numeric codes match relationRank directly so cached Uint8Array values serve as both relation and rank.
const REL_UNCOMPUTED = 0;
const REL_DISJOINT = 1;
const REL_UNKNOWN = 2;
const REL_INTERSECTS = 3;
const REL_CONTAINS = 4;
const REL_EXACT = 5;

const REL_NAMES: readonly StreamEvidence["region"]["relation"][] = [
  "unknown",
  "disjoint",
  "unknown",
  "intersects",
  "contains",
  "exact",
];

const REL_CODE_BY_NAME: Record<StreamEvidence["region"]["relation"], number> = {
  disjoint: REL_DISJOINT,
  unknown: REL_UNKNOWN,
  intersects: REL_INTERSECTS,
  contains: REL_CONTAINS,
  exact: REL_EXACT,
};

const CAPABILITY_STATUS_RANK: Record<CapabilityStatus, number> = {
  operational: 4,
  limited: 3,
  unknown: 2,
  unavailable: 1,
};

const EMPTY_RIGHTS: readonly RightsEvidence[] = [];
const EMPTY_ENTRIES: readonly StreamEntry[] = [];

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

function appendUniqueReason(
  target: CoverageReasonCode[],
  reason: CoverageReasonCode,
): CoverageReasonCode[] {
  if (!target.includes(reason)) target.push(reason);
  return target;
}

function validPage(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > MAX_PAGE_LIMIT) {
    throw new CoverageHttpError(400, "INVALID_QUERY", "Invalid pagination");
  }
  return value;
}

function validOffset(value: number | undefined): number {
  if (value === undefined) return 0;
  if (!Number.isInteger(value) || value < 0 || value > MAX_OFFSET) {
    throw new CoverageHttpError(400, "INVALID_QUERY", "Invalid pagination");
  }
  return value;
}

function withDeadline<T>(
  operation: Promise<T>,
  timeoutMs: number,
  timeoutError: () => Error,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(timeoutError());
    }, timeoutMs);
    timer.unref?.();
    operation.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function freshnessRank(freshness: FreshnessStatus): number {
  return { current: 5, stale: 4, expired: 3, unknown: 2, "not-applicable": 1 }[freshness];
}

function policyExcluded(
  rights: readonly RightsEvidence[],
  policy: CoverageCollection["policy"],
): boolean {
  if (!policy || rights.length === 0) return false;
  return rights.every(
    (right) =>
      (right.commercialUse === "no" && !policy.allowNonCommercial) ||
      (right.commercialUse === "unknown" && !policy.allowGreyArea),
  );
}

function fallbackRightForStream(stream: StreamEvidence): RightsEvidence {
  return {
    key: `unknown:${stream.key}`,
    qualifiedDatasetKey: stream.key,
    owner: stream.owner,
    sourceId: stream.attributionSourceId ?? stream.sourceId,
    commercialUse: "unknown",
    redistribution: { sourceData: "unknown", derivedData: "unknown" },
    usageConditions: [],
    lineageKnown: false,
  };
}

function deduplicateRights(records: readonly RightsEvidence[]): RightsEvidence[] {
  const byKey = new Map<string, RightsEvidence>();
  for (const record of records) {
    byKey.set(record.key, record);
  }
  return [...byKey.values()];
}

interface ProviderRuntimeInfo {
  status: RuntimeStatus;
  reason?: CoverageReasonCode;
  evidence?: RuntimeEvidence;
}

function providerRuntime(
  provider: CoverageProviderDescriptor,
  collection: CoverageCollection,
  now: Date,
  indexes?: RuntimeLookupIndexes,
): ProviderRuntimeInfo {
  const runtime = runtimeForProvider(provider, collection, now, indexes);
  const snapshot = runtime.snapshot;
  return {
    status: runtime.status,
    ...(runtime.reason ? { reason: runtime.reason } : {}),
    ...(runtime.observedAt
      ? {
          evidence: {
            key: `runtime:${provider.integrationId}:${provider.providerId}`.slice(0, 512),
            owner: { kind: "integration", id: provider.integrationId },
            providerId: provider.providerId,
            status: runtime.status,
            observedAt: runtime.observedAt,
            validUntil: runtime.observedAt
              ? new Date(
                  Date.parse(runtime.observedAt) + (runtime.maxAgeMs ?? PASSIVE_HEALTH_MAX_AGE_MS),
                ).toISOString()
              : null,
            policy: {
              basis:
                runtime.origin === "scheduled"
                  ? "scheduled-health-check"
                  : "passive-provider-observation",
              maxAgeSeconds: (runtime.maxAgeMs ?? PASSIVE_HEALTH_MAX_AGE_MS) / 1000,
              version: "coverage-v1",
              provenance:
                runtime.origin === "scheduled"
                  ? "Cached integration health check"
                  : "Redis circuit observation; no probe was acquired",
            },
            ...(runtime.reason ? { reason: runtime.reason } : {}),
            ...(snapshot?.lastOperatorMessage
              ? { message: snapshot.lastOperatorMessage.slice(0, 500) }
              : {}),
          },
        }
      : {}),
  };
}

function bindingForIntegration(
  integration: LoadedIntegration | undefined,
  collection: CoverageCollection,
): CapabilityCandidate["binding"] {
  if (!integration) return "unknown";
  if (!(integration.manifest.requires ?? []).some((req) => !req.optional)) return "not-required";
  return collection.requirementStates?.get(integration.id) ?? "unknown";
}

function combineBindings(
  left: CapabilityCandidate["binding"],
  right: CapabilityCandidate["binding"],
): CapabilityCandidate["binding"] {
  if (left === "missing" || right === "missing") return "missing";
  if (left === "unknown" || right === "unknown") return "unknown";
  if (left === "resolved" || right === "resolved") return "resolved";
  return "not-required";
}

function combineRuntimeStatuses(left: RuntimeStatus, right: RuntimeStatus): RuntimeStatus {
  if (left === "down" || right === "down") return "down";
  if (left === "unconfigured" || right === "unconfigured") return "unconfigured";
  if (left === "unknown" || right === "unknown") return "unknown";
  if (left === "degraded" || right === "degraded") return "degraded";
  return "up";
}

function missingCandidate(operationId: CoverageDomainOperationId): CapabilityCandidate {
  return {
    id: `missing:${operationId}`,
    providerId: "none",
    label: "No registered provider",
    enabled: false,
    operationSupported: "unknown",
    binding: "unknown",
    runtime: "unknown",
    presence: "unknown",
    regionRelation: "unknown",
    freshness: "unknown",
    freshnessUsable: false,
    requiredEvidenceKeys: [],
    reasons: ["binding_missing", "no_publication_evidence"],
  };
}

interface StreamFreshenedState {
  stream: StreamEvidence;
  deadline: string | null;
  freshnessRank: number;
  freshnessUsable: boolean;
  partialRank: number;
  qualifiedWithoutRelation: boolean;
  activePresence: StreamEvidence["presence"];
  baseCombinedReasons: readonly CoverageReasonCode[];
  hasAttentionWithoutRelation: boolean;
}

interface StreamEntry {
  readonly index: number;
  readonly raw: StreamEvidence;
  readonly isUnassigned: boolean;
  readonly bounds: Wgs84Bounds | undefined;
  readonly hasValidBounds: boolean;
  readonly isNonDateline: boolean;
  readonly sourceRights: readonly RightsEvidence[];
  readonly rightsWithFallback: readonly RightsEvidence[];
  readonly sourcePolicyExcluded: boolean;
  readonly rightsWithFallbackPolicyExcluded: boolean;
  readonly sourceName: string;
  readonly integration: LoadedIntegration | undefined;
  readonly enabled: boolean;
  freshened: StreamFreshenedState | null;
}

interface CombinedEvidenceResult {
  readonly keys: readonly string[];
  readonly bestEntry: StreamEntry | null;
  readonly presence: StreamEvidence["presence"];
  readonly relation: StreamEvidence["region"]["relation"];
  readonly freshness: FreshnessStatus;
  readonly freshnessUsable: boolean;
  readonly reasons: readonly CoverageReasonCode[];
}

const EMPTY_COMBINED_EVIDENCE: CombinedEvidenceResult = {
  keys: [],
  bestEntry: null,
  presence: "unknown",
  relation: "unknown",
  freshness: "unknown",
  freshnessUsable: false,
  reasons: ["no_publication_evidence"],
};

interface RegionEvalContext {
  readonly region: CoverageRegion;
  readonly isUnassigned: boolean;
  readonly key: string;
  readonly keySet: ReadonlySet<string> | null;
  readonly bounds: Wgs84Bounds | undefined;
  readonly hasValidBounds: boolean;
  readonly isNonDateline: boolean;
  readonly relationCache: Uint8Array | null;
  readonly combinedCache: Map<readonly StreamEntry[], CombinedEvidenceResult> | null;
}

function createRegionEvalContext(
  region: CoverageRegion,
  relationCache: Uint8Array | null,
  combinedCache: Map<readonly StreamEntry[], CombinedEvidenceResult> | null,
): RegionEvalContext {
  const bounds = region.bounds;
  const hasValidBounds = bounds !== undefined && isValidWgs84Bounds(bounds);
  const isNonDateline = hasValidBounds && bounds[0] < bounds[2];
  const keySet =
    region.aliases && region.aliases.length > 0 ? new Set([region.key, ...region.aliases]) : null;
  return {
    region,
    isUnassigned: region.key === "unassigned",
    key: region.key,
    keySet,
    bounds: hasValidBounds ? bounds : undefined,
    hasValidBounds,
    isNonDateline,
    relationCache,
    combinedCache,
  };
}

function computeRegionRelationCode(
  regionCtx: RegionEvalContext,
  streamRegion: StreamEvidence["region"],
  streamBounds: Wgs84Bounds | undefined,
  streamHasValidBounds: boolean,
  streamIsNonDateline: boolean,
): number {
  if (regionCtx.isUnassigned) return REL_UNKNOWN;
  const keys = streamRegion.keys;
  if (keys.length > 0) {
    if (regionCtx.keySet) {
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (key !== undefined && regionCtx.keySet.has(key)) return REL_EXACT;
      }
    } else {
      for (let i = 0; i < keys.length; i++) {
        if (keys[i] === regionCtx.key) return REL_EXACT;
      }
    }
  }
  if (!regionCtx.hasValidBounds || !streamHasValidBounds) return REL_UNKNOWN;
  if (regionCtx.isNonDateline && streamIsNonDateline && regionCtx.bounds && streamBounds) {
    const [wA, sA, eA, nA] = regionCtx.bounds;
    const [wB, sB, eB, nB] = streamBounds;
    if (nA <= sB || nB <= sA || eA <= wB || eB <= wA) return REL_DISJOINT;
    if (wA === wB && sA === sB && eA === eB && nA === nB) return REL_EXACT;
    if (sB <= sA && nB >= nA && wB <= wA && eB >= eA) return REL_CONTAINS;
    return REL_INTERSECTS;
  }
  return REL_CODE_BY_NAME[relateRegions(regionCtx.region, streamRegion).relation];
}

function relationCodeForEntry(regionCtx: RegionEvalContext, entry: StreamEntry): number {
  const cache = regionCtx.relationCache;
  if (cache) {
    const cached = cache[entry.index];
    if (cached !== undefined && cached !== REL_UNCOMPUTED) return cached;
    const computed = computeRegionRelationCode(
      regionCtx,
      entry.raw.region,
      entry.bounds,
      entry.hasValidBounds,
      entry.isNonDateline,
    );
    cache[entry.index] = computed;
    return computed;
  }
  return computeRegionRelationCode(
    regionCtx,
    entry.raw.region,
    entry.bounds,
    entry.hasValidBounds,
    entry.isNonDateline,
  );
}

function relationNameFromCode(code: number): StreamEvidence["region"]["relation"] {
  return REL_NAMES[code] ?? "unknown";
}

function ensureFreshened(entry: StreamEntry, now: Date): StreamFreshenedState {
  if (entry.freshened) return entry.freshened;
  const { stream, deadline } = freshenStreamWithDeadline(entry.raw, now);
  const usable = freshnessUsable(stream);
  const baseCombinedReasons =
    stream.region.basis === "declared" && !stream.reasons.includes("declared_only")
      ? [...stream.reasons, "declared_only" as const]
      : stream.reasons;
  const activePresence: StreamEvidence["presence"] =
    stream.publication.active === true
      ? stream.presence
      : stream.publication.active === false
        ? "not-configured"
        : "unknown";
  const hasAttentionWithoutRelation =
    stream.reasons.some((reason) => reason !== "empty_observation") ||
    (stream.freshness !== "current" && stream.freshness !== "not-applicable");
  const state: StreamFreshenedState = {
    stream,
    deadline,
    freshnessRank: freshnessRank(stream.freshness),
    freshnessUsable: usable,
    partialRank: stream.reasons.includes("source_partial") ? 1 : 0,
    qualifiedWithoutRelation:
      stream.publication.active === true &&
      (stream.presence === "present" || stream.presence === "empty") &&
      usable,
    activePresence,
    baseCombinedReasons,
    hasAttentionWithoutRelation,
  };
  entry.freshened = state;
  return state;
}

function isBetterCandidate(
  a: StreamFreshenedState,
  relA: number,
  b: StreamFreshenedState,
  relB: number,
): boolean {
  if (relA !== relB) return relA > relB;
  if (a.freshnessRank !== b.freshnessRank) return a.freshnessRank > b.freshnessRank;
  if (a.partialRank !== b.partialRank) return a.partialRank < b.partialRank;
  return a.stream.key.localeCompare(b.stream.key) < 0;
}

function combinedEvidenceForGroup(
  group: readonly StreamEntry[],
  regionCtx: RegionEvalContext,
  now: Date,
): CombinedEvidenceResult {
  if (group.length === 0) return EMPTY_COMBINED_EVIDENCE;
  const cached = regionCtx.combinedCache?.get(group);
  if (cached) return cached;

  let bestQualified: StreamEntry | undefined;
  let bestQualifiedFresh: StreamFreshenedState | undefined;
  let bestQualifiedRel = 0;

  let bestFallback: StreamEntry | undefined;
  let bestFallbackFresh: StreamFreshenedState | undefined;
  let bestFallbackRel = 0;

  for (let i = 0; i < group.length; i++) {
    const entry = group[i];
    if (!entry) continue;
    const rel = relationCodeForEntry(regionCtx, entry);
    if (bestQualifiedFresh) {
      if (rel === REL_DISJOINT || rel < bestQualifiedRel) continue;
      const fresh = ensureFreshened(entry, now);
      if (
        fresh.qualifiedWithoutRelation &&
        isBetterCandidate(fresh, rel, bestQualifiedFresh, bestQualifiedRel)
      ) {
        bestQualified = entry;
        bestQualifiedFresh = fresh;
        bestQualifiedRel = rel;
      }
      continue;
    }
    if (bestFallbackFresh && rel === REL_DISJOINT && bestFallbackRel > REL_DISJOINT) {
      continue;
    }
    const fresh = ensureFreshened(entry, now);
    if (rel !== REL_DISJOINT && fresh.qualifiedWithoutRelation) {
      bestQualified = entry;
      bestQualifiedFresh = fresh;
      bestQualifiedRel = rel;
    } else if (
      !bestFallbackFresh ||
      isBetterCandidate(fresh, rel, bestFallbackFresh, bestFallbackRel)
    ) {
      bestFallback = entry;
      bestFallbackFresh = fresh;
      bestFallbackRel = rel;
    }
  }

  const best = bestQualified ?? bestFallback;
  const bestFresh = bestQualifiedFresh ?? bestFallbackFresh;
  const bestRel = bestQualifiedFresh ? bestQualifiedRel : bestFallbackRel;
  if (!best || !bestFresh) {
    regionCtx.combinedCache?.set(group, EMPTY_COMBINED_EVIDENCE);
    return EMPTY_COMBINED_EVIDENCE;
  }

  let reasons = bestFresh.baseCombinedReasons;
  if (bestRel === REL_UNKNOWN && !reasons.includes("region_unknown")) {
    reasons = [...reasons, "region_unknown"];
  } else if (bestRel === REL_DISJOINT && !reasons.includes("source_disjoint")) {
    reasons = [...reasons, "source_disjoint"];
  }

  const result: CombinedEvidenceResult = {
    keys: [bestFresh.stream.key],
    bestEntry: best,
    presence: bestFresh.activePresence,
    relation: relationNameFromCode(bestRel),
    freshness: bestFresh.stream.freshness,
    freshnessUsable: bestFresh.freshnessUsable,
    reasons,
  };
  regionCtx.combinedCache?.set(group, result);
  return result;
}

function combineTwoRequiredEvidence(
  left: CombinedEvidenceResult,
  right: CombinedEvidenceResult,
  leftEmpty: boolean,
  rightEmpty: boolean,
): {
  keys: string[];
  presence: StreamEvidence["presence"];
  relation: StreamEvidence["region"]["relation"];
  freshness: FreshnessStatus;
  freshnessUsable: boolean;
  reasons: CoverageReasonCode[];
} {
  const presence: StreamEvidence["presence"] =
    left.presence === "not-configured" || right.presence === "not-configured"
      ? "not-configured"
      : left.presence === "unknown" || right.presence === "unknown"
        ? "unknown"
        : left.presence === "present" || right.presence === "present"
          ? "present"
          : left.presence === "empty" || right.presence === "empty"
            ? "empty"
            : "unknown";
  const relation: StreamEvidence["region"]["relation"] =
    left.relation === "disjoint" || right.relation === "disjoint"
      ? "disjoint"
      : left.relation === "unknown" || right.relation === "unknown"
        ? "unknown"
        : left.relation === "intersects" || right.relation === "intersects"
          ? "intersects"
          : left.relation === "contains" || right.relation === "contains"
            ? "contains"
            : "exact";
  const freshness: FreshnessStatus =
    left.freshness === "unknown" || right.freshness === "unknown"
      ? "unknown"
      : left.freshness === "expired" || right.freshness === "expired"
        ? "expired"
        : left.freshness === "stale" || right.freshness === "stale"
          ? "stale"
          : left.freshness === "not-applicable" && right.freshness === "not-applicable"
            ? "not-applicable"
            : "current";
  const reasons: CoverageReasonCode[] = [...left.reasons];
  for (const reason of right.reasons) appendUniqueReason(reasons, reason);
  if (leftEmpty || rightEmpty) appendUniqueReason(reasons, "no_publication_evidence");
  return {
    keys: [...left.keys, ...right.keys],
    presence,
    relation,
    freshness,
    freshnessUsable: left.freshnessUsable && right.freshnessUsable,
    reasons,
  };
}

interface PrecomputedProvider {
  readonly provider: CoverageProviderDescriptor;
  readonly binding: CapabilityCandidate["binding"];
  readonly runtime: ProviderRuntimeInfo;
}

interface PrecomputedOpProvider {
  readonly provider: CoverageProviderDescriptor;
  readonly binding: CapabilityCandidate["binding"];
  readonly runtime: ProviderRuntimeInfo;
  readonly operationSupported: CapabilityCandidate["operationSupported"];
  readonly evidenceGroup: readonly StreamEntry[];
}

interface PrecomputedEvPair {
  readonly id: string;
  readonly providerId: string;
  readonly label: string;
  readonly enabled: boolean;
  readonly binding: CapabilityCandidate["binding"];
  readonly runtime: RuntimeStatus;
  readonly runtimeReasons: readonly CoverageReasonCode[];
  readonly hasNoRights: boolean;
  readonly routingIdx: number;
  readonly chargerIdx: number;
}

type PrecomputedOperation =
  | {
      readonly mode: "standard";
      readonly id: CoverageDomainOperationId;
      readonly domain: CoverageDomain;
      readonly providers: readonly PrecomputedOpProvider[];
    }
  | {
      readonly mode: "ev-fallback";
      readonly id: "ev.route-planning";
      readonly domain: "ev";
      readonly providers: readonly PrecomputedOpProvider[];
    }
  | {
      readonly mode: "ev-conjunction";
      readonly id: "ev.route-planning";
      readonly domain: "ev";
      readonly routingGroups: readonly (readonly StreamEntry[])[];
      readonly chargerGroups: readonly (readonly StreamEntry[])[];
      readonly runtimeEntries: readonly { key: string; evidence: RuntimeEvidence }[];
      readonly pairs: readonly PrecomputedEvPair[];
    };

interface EvaluationIndex {
  readonly collection: CoverageCollection;
  readonly now: Date;
  readonly entries: readonly StreamEntry[];
  readonly scopedEntries: readonly StreamEntry[];
  readonly unassignedEntries: readonly StreamEntry[];
  readonly entriesByKey: ReadonlyMap<string, readonly StreamEntry[]>;
  readonly hasDuplicateStreamKeys: boolean;
  readonly hasDuplicateRightKeys: boolean;
  readonly operations: readonly PrecomputedOperation[];
}

function getBucket(
  byIntegration: Map<string, Map<string, Map<string, StreamEntry[]>>>,
  integrationId: string,
  domain: string,
  streamKind: string,
): readonly StreamEntry[] {
  return byIntegration.get(integrationId)?.get(domain)?.get(streamKind) ?? EMPTY_ENTRIES;
}

function buildEvaluationIndex(collection: CoverageCollection, now: Date): EvaluationIndex {
  const integrationById = new Map<string, LoadedIntegration>();
  for (const integration of collection.catalog.integrations) {
    if (!integrationById.has(integration.id)) integrationById.set(integration.id, integration);
  }

  const healthById = new Map<string, IntegrationHealthSnapshot["results"][number]>();
  for (const result of collection.integrationHealth.results) {
    if (!healthById.has(result.id)) healthById.set(result.id, result);
  }

  const runtimeLookup: RuntimeLookupIndexes = { integrationById, healthById };

  const integrationRightsByOwner = new Map<string, Map<string, RightsEvidence[]>>();
  const serviceRightsByOwner = new Map<string, Map<string, RightsEvidence[]>>();
  const seenRightKeys = new Set<string>();
  let hasDuplicateRightKeys = false;
  for (const record of collection.catalog.rights) {
    if (seenRightKeys.has(record.key)) hasDuplicateRightKeys = true;
    else seenRightKeys.add(record.key);
    const byOwner =
      record.owner.kind === "integration" ? integrationRightsByOwner : serviceRightsByOwner;
    let bySource = byOwner.get(record.owner.id);
    if (!bySource) {
      bySource = new Map();
      byOwner.set(record.owner.id, bySource);
    }
    let list = bySource.get(record.sourceId);
    if (!list) {
      list = [];
      bySource.set(record.sourceId, list);
    }
    list.push(record);
  }

  const entries: StreamEntry[] = [];
  const scopedEntries: StreamEntry[] = [];
  const unassignedEntries: StreamEntry[] = [];
  const entriesByKey = new Map<string, StreamEntry[]>();
  const catalogByIntegrationId = new Map<string, StreamEntry[]>();
  const integrationStreamsByDomainAndKind = new Map<
    string,
    Map<string, Map<string, StreamEntry[]>>
  >();
  const dataManagerScheduleStreams: StreamEntry[] = [];
  let hasDuplicateStreamKeys = false;

  const policy = collection.policy;
  for (let i = 0; i < collection.streams.length; i++) {
    const stream = collection.streams[i];
    if (!stream) continue;
    const byOwner =
      stream.owner.kind === "integration" ? integrationRightsByOwner : serviceRightsByOwner;
    const sourceKey = stream.attributionSourceId ?? stream.sourceId;
    const sourceRights = byOwner.get(stream.owner.id)?.get(sourceKey) ?? EMPTY_RIGHTS;
    const rightsWithFallback =
      sourceRights.length === 0
        ? [fallbackRightForStream(stream)]
        : sourceRights.length === 1 || !hasDuplicateRightKeys
          ? sourceRights
          : deduplicateRights(sourceRights);

    const bounds = stream.region.bounds;
    const hasValidBounds = bounds !== undefined && isValidWgs84Bounds(bounds);
    const isNonDateline = hasValidBounds && bounds[0] < bounds[2];
    const unassigned = isUnassigned(stream);
    const integration =
      stream.owner.kind === "integration" ? integrationById.get(stream.owner.id) : undefined;
    const enabled = stream.owner.kind === "service" ? true : (integration?.enabled ?? false);

    const entry: StreamEntry = {
      index: i,
      raw: stream,
      isUnassigned: unassigned,
      bounds: hasValidBounds ? bounds : undefined,
      hasValidBounds,
      isNonDateline,
      sourceRights,
      rightsWithFallback,
      sourcePolicyExcluded: policyExcluded(sourceRights, policy),
      rightsWithFallbackPolicyExcluded: policyExcluded(rightsWithFallback, policy),
      sourceName: sourceRights[0]?.name ?? stream.region.label ?? stream.sourceId,
      integration,
      enabled,
      freshened: null,
    };

    entries.push(entry);
    if (unassigned) unassignedEntries.push(entry);
    else scopedEntries.push(entry);

    const existingKeyList = entriesByKey.get(stream.key);
    if (existingKeyList) {
      hasDuplicateStreamKeys = true;
      existingKeyList.push(entry);
    } else {
      entriesByKey.set(stream.key, [entry]);
    }

    if (stream.owner.kind === "integration") {
      if (stream.stream === "catalog") {
        let catList = catalogByIntegrationId.get(stream.owner.id);
        if (!catList) {
          catList = [];
          catalogByIntegrationId.set(stream.owner.id, catList);
        }
        catList.push(entry);
      }
      let byDomain = integrationStreamsByDomainAndKind.get(stream.owner.id);
      if (!byDomain) {
        byDomain = new Map();
        integrationStreamsByDomainAndKind.set(stream.owner.id, byDomain);
      }
      let byKind = byDomain.get(stream.domain);
      if (!byKind) {
        byKind = new Map();
        byDomain.set(stream.domain, byKind);
      }
      let kindList = byKind.get(stream.stream);
      if (!kindList) {
        kindList = [];
        byKind.set(stream.stream, kindList);
      }
      kindList.push(entry);
    } else if (
      stream.owner.kind === "service" &&
      stream.owner.id === "data-manager" &&
      stream.stream === "schedule"
    ) {
      dataManagerScheduleStreams.push(entry);
    }
  }

  const byKey = (key: string): readonly StreamEntry[] => entriesByKey.get(key) ?? EMPTY_ENTRIES;
  const catalogForProvider = (integrationId: string): readonly StreamEntry[] =>
    catalogByIntegrationId.get(integrationId) ?? EMPTY_ENTRIES;

  const evidenceEntriesForProvider = (
    provider: CoverageProviderDescriptor,
    operationId: CoverageDomainOperationId,
  ): readonly StreamEntry[] => {
    if (operationId === "pois.search") {
      if (provider.integrationId === "poi-overture" && provider.providerId === "overture") {
        return byKey("service:data-manager:overture-places");
      }
      // The data-manager search index is only evidence for an explicitly local
      // search provider. A remote provider (including Overpass) must not borrow
      // the local index's region/publication facts merely because both serve
      // POIs; its catalog declaration remains unknown until it has a native
      // publication adapter.
      if (provider.integrationId === "search" && provider.providerId === "osm-search") {
        return byKey("service:data-manager:osm-search");
      }
      return catalogForProvider(provider.integrationId);
    }
    if (operationId === "pois.overture-enrichment") {
      // Any provider that offers details is reported as supporting enrichment,
      // so it cites what it declares, as it does for search.
      return provider.integrationId === "poi-overture" && provider.providerId === "overture"
        ? byKey("service:data-manager:overture-places")
        : catalogForProvider(provider.integrationId);
    }
    if (operationId === "traffic.flow") return catalogForProvider(provider.integrationId);
    if (operationId === "traffic.road-conditions") {
      return catalogForProvider(provider.integrationId);
    }
    if (operationId === "traffic.traffic-aware-routing") return byKey("traffic:graph");
    if (provider.kind === "data-source") {
      const wanted = new Set(provider.sourceIds);
      // An integration serving several domains owns streams of all of them.
      const domain = operationId.split(".")[0] ?? "";
      const kind = LIVE_OPERATIONS.has(operationId) ? "live" : "static";
      const candidates = getBucket(
        integrationStreamsByDomainAndKind,
        provider.integrationId,
        domain,
        kind,
      );
      if (candidates.length > 0) {
        const matches = candidates.filter((entry) =>
          wanted.has(entry.raw.attributionSourceId ?? entry.raw.sourceId),
        );
        if (matches.length > 0) return matches;
      }
      return getBucket(
        integrationStreamsByDomainAndKind,
        provider.integrationId,
        domain,
        "catalog",
      );
    }
    if (provider.kind === "transit") {
      if (
        provider.integrationId === "transit-motis" &&
        provider.providerId === "transit-motis-local"
      ) {
        return dataManagerScheduleStreams;
      }
      return catalogForProvider(provider.integrationId);
    }
    if (provider.kind === "realtime") return catalogForProvider(provider.integrationId);
    if (provider.kind === "geocoding") return catalogForProvider(provider.integrationId);
    return EMPTY_ENTRIES;
  };

  const evStaticEntries = (provider: CoverageProviderDescriptor): readonly StreamEntry[] => {
    const candidates = getBucket(
      integrationStreamsByDomainAndKind,
      provider.integrationId,
      "ev",
      "static",
    );
    if (candidates.length === 0) return EMPTY_ENTRIES;
    const wanted = new Set(provider.sourceIds);
    return candidates.filter((entry) =>
      wanted.has(entry.raw.attributionSourceId ?? entry.raw.sourceId),
    );
  };

  const policyFilterCache = new Map<readonly StreamEntry[], readonly StreamEntry[]>();
  const applyPolicyFilter = (group: readonly StreamEntry[]): readonly StreamEntry[] => {
    if (!policy || group.length === 0) return group;
    const cached = policyFilterCache.get(group);
    if (cached) return cached;
    let excludedCount = 0;
    for (let i = 0; i < group.length; i++) {
      if (group[i]?.sourcePolicyExcluded) excludedCount++;
    }
    const result =
      excludedCount === 0 || excludedCount === group.length
        ? group
        : group.filter((entry) => !entry.sourcePolicyExcluded);
    policyFilterCache.set(group, result);
    return result;
  };

  // Precompute runtime and binding once per provider, and bucket providers by operation once.
  const providersByOperation = new Map<CoverageDomainOperationId, PrecomputedProvider[]>();
  for (const definition of OPERATION_DEFINITIONS) {
    providersByOperation.set(definition.id, []);
  }
  for (const provider of collection.catalog.providers) {
    const precomputed: PrecomputedProvider = {
      provider,
      binding: bindingForIntegration(integrationById.get(provider.integrationId), collection),
      runtime: providerRuntime(provider, collection, now, runtimeLookup),
    };
    for (const definition of OPERATION_DEFINITIONS) {
      if (provider.supports[definition.id] !== undefined) {
        providersByOperation.get(definition.id)?.push(precomputed);
      }
    }
  }

  const operations: PrecomputedOperation[] = OPERATION_DEFINITIONS.map((definition) => {
    const opProviders = providersByOperation.get(definition.id) ?? [];
    if (definition.id === "ev.route-planning") {
      const relevant = opProviders.filter(
        ({ provider }) => provider.kind === "data-source" || provider.kind === "routing",
      );
      const routingProviders = relevant.filter(
        ({ provider }) =>
          provider.kind === "routing" && provider.supports["ev.route-planning"] === true,
      );
      const chargerProviders = relevant.filter(
        ({ provider }) =>
          provider.kind === "data-source" && provider.supports["ev.route-planning"] === true,
      );
      if (routingProviders.length > 0 && chargerProviders.length > 0) {
        const routingGroups = routingProviders.map(({ provider }) =>
          evidenceEntriesForProvider(provider, "addresses.forward-search"),
        );
        const chargerGroups = chargerProviders.map(({ provider }) => evStaticEntries(provider));
        const runtimeEntries: { key: string; evidence: RuntimeEvidence }[] = [];
        for (const r of routingProviders) {
          if (r.runtime.evidence) {
            runtimeEntries.push({ key: r.provider.candidateId, evidence: r.runtime.evidence });
          }
        }
        for (const c of chargerProviders) {
          if (c.runtime.evidence) {
            runtimeEntries.push({ key: c.provider.candidateId, evidence: c.runtime.evidence });
          }
        }
        const pairs: PrecomputedEvPair[] = [];
        for (let rIdx = 0; rIdx < routingProviders.length; rIdx++) {
          const routing = routingProviders[rIdx];
          const routingGroup = routingGroups[rIdx];
          if (!routing || !routingGroup) continue;
          for (let cIdx = 0; cIdx < chargerProviders.length; cIdx++) {
            const charger = chargerProviders[cIdx];
            const chargerGroup = chargerGroups[cIdx];
            if (!charger || !chargerGroup) continue;
            const runtimeReasons: CoverageReasonCode[] = [];
            if (routing.runtime.reason) runtimeReasons.push(routing.runtime.reason);
            if (charger.runtime.reason) runtimeReasons.push(charger.runtime.reason);
            pairs.push({
              id: `${routing.provider.candidateId}+charger:${charger.provider.candidateId}`.slice(
                0,
                512,
              ),
              providerId: `${routing.provider.providerId}+${charger.provider.providerId}`.slice(
                0,
                256,
              ),
              label: `${routing.provider.label} + ${charger.provider.label}`.slice(0, 512),
              enabled: routing.provider.enabled && charger.provider.enabled,
              binding: combineBindings(routing.binding, charger.binding),
              runtime: combineRuntimeStatuses(routing.runtime.status, charger.runtime.status),
              runtimeReasons,
              hasNoRights: chargerGroup.length === 0 && routingGroup.length === 0,
              routingIdx: rIdx,
              chargerIdx: cIdx,
            });
          }
        }
        return {
          mode: "ev-conjunction",
          id: "ev.route-planning",
          domain: "ev",
          routingGroups,
          chargerGroups,
          runtimeEntries,
          pairs,
        };
      }
      return {
        mode: "ev-fallback",
        id: "ev.route-planning",
        domain: "ev",
        providers: relevant.map(({ provider, binding, runtime }) => ({
          provider,
          binding,
          runtime,
          operationSupported: false,
          evidenceGroup: applyPolicyFilter(evidenceEntriesForProvider(provider, definition.id)),
        })),
      };
    }

    return {
      mode: "standard",
      id: definition.id,
      domain: definition.domain,
      providers: opProviders.map(({ provider, binding, runtime }) => ({
        provider,
        binding,
        runtime,
        operationSupported: provider.supports[definition.id] ?? "unknown",
        evidenceGroup: applyPolicyFilter(evidenceEntriesForProvider(provider, definition.id)),
      })),
    };
  });

  return {
    collection,
    now,
    entries,
    scopedEntries,
    unassignedEntries,
    entriesByKey,
    hasDuplicateStreamKeys,
    hasDuplicateRightKeys,
    operations,
  };
}

function streamEntriesForKeys(
  keys: readonly string[],
  index: EvaluationIndex,
): readonly StreamEntry[] {
  if (keys.length === 0) return EMPTY_ENTRIES;
  if (keys.length === 1) {
    const key = keys[0];
    return key !== undefined ? (index.entriesByKey.get(key) ?? EMPTY_ENTRIES) : EMPTY_ENTRIES;
  }
  const matched: StreamEntry[] = [];
  const seenIndices = new Set<number>();
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (key === undefined) continue;
    const list = index.entriesByKey.get(key);
    if (!list) continue;
    for (let j = 0; j < list.length; j++) {
      const entry = list[j];
      if (entry && !seenIndices.has(entry.index)) {
        seenIndices.add(entry.index);
        matched.push(entry);
      }
    }
  }
  if (matched.length > 1) {
    matched.sort((a, b) => a.index - b.index);
  }
  return matched;
}

function rightsForEntries(entries: readonly StreamEntry[]): RightsEvidence[] {
  if (entries.length === 0) return [];
  if (entries.length === 1) {
    const first = entries[0];
    return first ? [...first.rightsWithFallback] : [];
  }
  const byKey = new Map<string, RightsEvidence>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    const list = entry.rightsWithFallback;
    for (let j = 0; j < list.length; j++) {
      const record = list[j];
      if (record) byKey.set(record.key, record);
    }
  }
  return [...byKey.values()];
}

function buildStandardCandidate(
  opProvider: PrecomputedOpProvider,
  combined: CombinedEvidenceResult,
  index: EvaluationIndex,
  forceUnsupported: boolean,
): CapabilityCandidate {
  let isPolicyExcluded = false;
  let hasRights = false;
  if (combined.keys.length > 0) {
    if (!index.hasDuplicateStreamKeys && combined.bestEntry) {
      hasRights = true;
      isPolicyExcluded = combined.bestEntry.rightsWithFallbackPolicyExcluded;
    } else {
      const key = combined.keys[0];
      const matching =
        key !== undefined
          ? opProvider.evidenceGroup.filter((entry) => entry.raw.key === key)
          : EMPTY_ENTRIES;
      const rights = rightsForEntries(matching);
      hasRights = rights.length > 0;
      isPolicyExcluded = policyExcluded(rights, index.collection.policy);
    }
  }
  const reasons: CoverageReasonCode[] = [...combined.reasons];
  if (opProvider.runtime.reason) appendUniqueReason(reasons, opProvider.runtime.reason);
  if (isPolicyExcluded) appendUniqueReason(reasons, "policy_excluded");
  if (forceUnsupported) appendUniqueReason(reasons, "operation_unsupported");

  return {
    id: opProvider.provider.candidateId,
    providerId: opProvider.provider.providerId,
    label: opProvider.provider.label,
    enabled: opProvider.provider.enabled,
    operationSupported: forceUnsupported ? false : opProvider.operationSupported,
    binding: opProvider.binding,
    runtime: opProvider.runtime.status,
    presence: combined.presence,
    regionRelation: combined.relation,
    freshness: combined.freshness,
    freshnessUsable: combined.freshnessUsable,
    requiredEvidenceKeys: [...combined.keys],
    reasons,
    ...(!hasRights ? { optionalReasons: ["rights_unknown" as const] } : {}),
  };
}

function policyStateForCandidates(
  candidates: readonly CapabilityCandidate[],
  index: EvaluationIndex,
): "allowed" | "excluded" | "unknown" {
  const policy = index.collection.policy;
  if (policy === null) return "unknown";
  if (!index.hasDuplicateRightKeys) {
    let foundAny = false;
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      if (!candidate) continue;
      const keys = candidate.requiredEvidenceKeys;
      for (let j = 0; j < keys.length; j++) {
        const key = keys[j];
        if (key === undefined) continue;
        const list = index.entriesByKey.get(key);
        if (!list) continue;
        for (let k = 0; k < list.length; k++) {
          const entry = list[k];
          if (!entry) continue;
          foundAny = true;
          if (!entry.rightsWithFallbackPolicyExcluded) return "allowed";
        }
      }
    }
    return foundAny ? "excluded" : "allowed";
  }
  const allEntries: StreamEntry[] = [];
  for (const candidate of candidates) {
    for (const entry of streamEntriesForKeys(candidate.requiredEvidenceKeys, index)) {
      allEntries.push(entry);
    }
  }
  return policyExcluded(rightsForEntries(allEntries), policy) ? "excluded" : "allowed";
}

function evaluateCapabilitiesIndexed(
  index: EvaluationIndex,
  regionCtx: RegionEvalContext,
  assessment: UsageAssessment,
  includeDetails: boolean,
): {
  capabilities: Array<CapabilityResult & { operationRights?: RightsAssessmentSummary }>;
  runtimeEvidence: Map<string, RuntimeEvidence>;
} {
  const runtimeEvidence = new Map<string, RuntimeEvidence>();
  const capabilities = index.operations.map((operation) => {
    const candidates: CapabilityCandidate[] = [];
    if (operation.mode === "ev-conjunction") {
      const routingEvals = operation.routingGroups.map((group) =>
        combinedEvidenceForGroup(group, regionCtx, index.now),
      );
      const chargerEvals = operation.chargerGroups.map((group) =>
        combinedEvidenceForGroup(group, regionCtx, index.now),
      );
      for (let i = 0; i < operation.pairs.length; i++) {
        const pair = operation.pairs[i];
        if (!pair) continue;
        const chargerEval = chargerEvals[pair.chargerIdx];
        const routingEval = routingEvals[pair.routingIdx];
        const chargerGroup = operation.chargerGroups[pair.chargerIdx];
        const routingGroup = operation.routingGroups[pair.routingIdx];
        if (!chargerEval || !routingEval || !chargerGroup || !routingGroup) continue;
        const combined = combineTwoRequiredEvidence(
          chargerEval,
          routingEval,
          chargerGroup.length === 0,
          routingGroup.length === 0,
        );
        const reasons = combined.reasons;
        for (const r of pair.runtimeReasons) appendUniqueReason(reasons, r);
        candidates.push({
          id: pair.id,
          providerId: pair.providerId,
          label: pair.label,
          enabled: pair.enabled,
          operationSupported: true,
          binding: pair.binding,
          runtime: pair.runtime,
          presence: combined.presence,
          regionRelation: combined.relation,
          freshness: combined.freshness,
          freshnessUsable: combined.freshnessUsable,
          requiredEvidenceKeys: combined.keys,
          reasons,
          ...(pair.hasNoRights ? { optionalReasons: ["rights_unknown" as const] } : {}),
        });
      }
      if (includeDetails) {
        for (const entry of operation.runtimeEntries) {
          runtimeEvidence.set(entry.key, entry.evidence);
        }
      }
    } else {
      const forceUnsupported = operation.mode === "ev-fallback";
      for (let i = 0; i < operation.providers.length; i++) {
        const opProvider = operation.providers[i];
        if (!opProvider) continue;
        const combined = combinedEvidenceForGroup(opProvider.evidenceGroup, regionCtx, index.now);
        candidates.push(buildStandardCandidate(opProvider, combined, index, forceUnsupported));
        if (includeDetails && opProvider.runtime.evidence) {
          runtimeEvidence.set(opProvider.provider.candidateId, opProvider.runtime.evidence);
        }
      }
    }

    if (candidates.length === 0) candidates.push(missingCandidate(operation.id));
    const policyState = policyStateForCandidates(candidates, index);
    const result = evaluateCapabilityCandidates({
      operationId: operation.id,
      domain: operation.domain,
      candidates,
      policyState,
    });

    if (!includeDetails) return result;

    let selected = result.candidates[0];
    let selectedRank = selected ? CAPABILITY_STATUS_RANK[selected.status] : 0;
    for (let i = 1; i < result.candidates.length; i++) {
      const candidate = result.candidates[i];
      if (!candidate) continue;
      const r = CAPABILITY_STATUS_RANK[candidate.status];
      if (r > selectedRank) {
        selected = candidate;
        selectedRank = r;
      }
    }
    const selectedRights = selected
      ? rightsForEntries(streamEntriesForKeys(selected.requiredEvidenceKeys, index))
      : [];
    const operationRights = assessUsageRights(selectedRights, assessment);
    return { ...result, operationRights };
  });
  return { capabilities, runtimeEvidence };
}

function domainSummaries(capabilities: readonly CapabilityResult[]): CoverageReport["summary"] {
  const buckets = new Map<
    CoverageDomain,
    {
      total: number;
      operational: number;
      limited: number;
      unavailable: number;
      unknown: number;
      attention: number;
      reasons: CoverageReasonCode[];
      reasonSet: Set<CoverageReasonCode>;
    }
  >();
  for (const domain of COVERAGE_DOMAINS) {
    buckets.set(domain, {
      total: 0,
      operational: 0,
      limited: 0,
      unavailable: 0,
      unknown: 0,
      attention: 0,
      reasons: [],
      reasonSet: new Set(),
    });
  }
  for (let i = 0; i < capabilities.length; i++) {
    const item = capabilities[i];
    if (!item) continue;
    const bucket = buckets.get(item.domain);
    if (!bucket) continue;
    bucket.total++;
    bucket[item.status]++;
    if (item.status !== "operational") bucket.attention++;
    for (let j = 0; j < item.reasons.length; j++) {
      const reason = item.reasons[j];
      if (reason !== undefined && !bucket.reasonSet.has(reason)) {
        bucket.reasonSet.add(reason);
        bucket.reasons.push(reason);
      }
    }
  }
  return COVERAGE_DOMAINS.map((domain) => {
    const b = buckets.get(domain);
    if (!b) {
      return {
        domain,
        status: "unavailable" as const,
        operational: 0,
        limited: 0,
        unavailable: 0,
        unknown: 0,
        attention: 0,
        reasons: [],
      };
    }
    const status: CapabilityStatus =
      b.total > 0 && b.operational === b.total
        ? "operational"
        : b.operational > 0 || b.limited > 0
          ? "limited"
          : b.unknown > 0
            ? "unknown"
            : "unavailable";
    return {
      domain,
      status,
      operational: b.operational,
      limited: b.limited,
      unavailable: b.unavailable,
      unknown: b.unknown,
      attention: b.attention,
      reasons: b.reasons,
    };
  });
}

function buildSourceRow(
  stream: StreamEvidence,
  freshnessDeadline: string | null,
  relation: StreamEvidence["region"]["relation"],
  rights: readonly RightsEvidence[],
  name: string,
  integration: LoadedIntegration | undefined,
  enabled: boolean,
  assessment: UsageAssessment,
): CoverageSourceRow {
  const assessed = assessUsageRights(rights, assessment);
  const reasons = unique([
    ...stream.reasons,
    ...assessed.reasons,
    ...(relation === "unknown" ? (["region_unknown"] as CoverageReasonCode[]) : []),
    ...(relation === "disjoint" ? (["source_disjoint"] as CoverageReasonCode[]) : []),
  ]);
  const correctiveLinks: CoverageSourceRow["correctiveLinks"] = [];
  if (integration) {
    correctiveLinks.push({
      label: "Integration settings",
      href: `/admin/integrations/${encodeURIComponent(integration.id)}`,
    });
  }
  if (stream.owner.kind === "service") {
    correctiveLinks.push({ label: "Data services", href: "/admin/system/services" });
  }
  if (stream.domain === "transit") {
    correctiveLinks.push({ label: "Transit sources", href: "/admin/data/transit" });
  }
  return {
    key: stream.key,
    sourceId: stream.sourceId,
    name,
    ...(stream.count ? { count: stream.count } : {}),
    owner: stream.owner,
    domain: stream.domain,
    stream: stream.stream,
    enabled,
    active: stream.publication.active,
    region: { ...stream.region, relation },
    presence: stream.presence,
    freshness: stream.freshness,
    lastAttemptAt: stream.attempt.at,
    lastSuccessfulCheckAt: stream.lastSuccessfulCheckAt,
    lastPublishedAt: stream.publication.publishedAt,
    upstreamAsOf: stream.upstreamAsOf,
    expiresAt: stream.expiresAt,
    latestAttempt: stream.attempt,
    freshnessDeadline,
    rights: assessed,
    reasons,
    correctiveLinks,
  };
}

function needsAttention(row: CoverageSourceRow): boolean {
  return (
    row.reasons.some((reason) => reason !== "empty_observation") ||
    !["current", "not-applicable"].includes(row.freshness) ||
    ["review-required", "not-permitted", "conditions-apply"].includes(row.rights.status)
  );
}

function countOperationalRegionSources(
  index: EvaluationIndex,
  regionCtx: RegionEvalContext,
): { sourceCount: number; attentionCount: number } {
  if (regionCtx.isUnassigned) {
    // Every unassigned stream has relation "unknown", which adds "region_unknown"
    // to row.reasons and therefore always needs attention.
    const count = index.unassignedEntries.length;
    return { sourceCount: count, attentionCount: count };
  }
  let sourceCount = 0;
  let attentionCount = 0;
  const scoped = index.scopedEntries;
  for (let i = 0; i < scoped.length; i++) {
    const entry = scoped[i];
    if (!entry) continue;
    const rel = relationCodeForEntry(regionCtx, entry);
    if (rel === REL_DISJOINT) continue;
    sourceCount++;
    if (rel === REL_UNKNOWN) {
      attentionCount++;
    } else if (ensureFreshened(entry, index.now).hasAttentionWithoutRelation) {
      attentionCount++;
    }
  }
  return { sourceCount, attentionCount };
}

function sourceRowsForIndexed(
  index: EvaluationIndex,
  regionCtx: RegionEvalContext,
  assessment: UsageAssessment,
  query: Pick<CoverageReportQuery, "domain" | "attention" | "enabled"> = {},
): CoverageSourceRow[] {
  const candidates = regionCtx.isUnassigned ? index.unassignedEntries : index.scopedEntries;
  const rows: CoverageSourceRow[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const entry = candidates[i];
    if (!entry) continue;
    if (query.domain && entry.raw.domain !== query.domain) continue;
    if (query.enabled !== undefined && entry.enabled !== query.enabled) continue;
    const rel = regionCtx.isUnassigned ? REL_UNKNOWN : relationCodeForEntry(regionCtx, entry);
    if (!regionCtx.isUnassigned && rel === REL_DISJOINT) continue;
    const fresh = ensureFreshened(entry, index.now);
    if (
      query.attention &&
      assessment === "operational" &&
      rel !== REL_UNKNOWN &&
      !fresh.hasAttentionWithoutRelation
    ) {
      continue;
    }
    const row = buildSourceRow(
      fresh.stream,
      fresh.deadline,
      relationNameFromCode(rel),
      entry.sourceRights,
      entry.sourceName,
      entry.integration,
      entry.enabled,
      assessment,
    );
    if (query.attention && !needsAttention(row)) continue;
    rows.push(row);
  }
  return rows.sort((a, b) => a.key.localeCompare(b.key));
}

function nextDeadlineAt(rows: readonly CoverageSourceRow[], now: Date): string | null {
  let earliest = Number.POSITIVE_INFINITY;
  const nowMs = now.getTime();
  for (let i = 0; i < rows.length; i++) {
    const deadline = rows[i]?.freshnessDeadline;
    if (!deadline) continue;
    const parsed = Date.parse(deadline);
    if (Number.isFinite(parsed) && parsed > nowMs && parsed < earliest) {
      earliest = parsed;
    }
  }
  return Number.isFinite(earliest) ? new Date(earliest).toISOString() : null;
}

function countPolicyGated(
  catalog: CoverageCatalog,
  policy: CoverageCollection["policy"],
): { gatedSources: number; gatedIntegrations: number } {
  if (!policy) return { gatedSources: 0, gatedIntegrations: 0 };
  let gatedSources = 0;
  const integrationRightCounts = new Map<string, { total: number; gated: number }>();
  for (let i = 0; i < catalog.rights.length; i++) {
    const right = catalog.rights[i];
    if (!right) continue;
    const isGated =
      (right.commercialUse === "no" && !policy.allowNonCommercial) ||
      (right.commercialUse === "unknown" && !policy.allowGreyArea);
    if (isGated) gatedSources++;
    if (right.owner.kind === "integration") {
      let counts = integrationRightCounts.get(right.owner.id);
      if (!counts) {
        counts = { total: 0, gated: 0 };
        integrationRightCounts.set(right.owner.id, counts);
      }
      counts.total++;
      if (isGated) counts.gated++;
    }
  }
  const gatedIntegrationIds = new Set<string>();
  for (let i = 0; i < catalog.integrations.length; i++) {
    const integration = catalog.integrations[i];
    if (!integration) continue;
    const counts = integrationRightCounts.get(integration.id);
    if (counts && counts.total > 0 && counts.gated === counts.total) {
      gatedIntegrationIds.add(integration.id);
    }
  }
  return { gatedSources, gatedIntegrations: gatedIntegrationIds.size };
}

export class CoverageService {
  private readonly revisions = new Map<string, CoverageRevision>();
  private readonly now: () => Date;
  private readonly collector: (options: CoverageCollectorOptions) => Promise<CoverageCollection>;
  private readonly collectorOptions: CoverageCollectorOptions;
  private rawInFlight: Promise<CoverageCollection> | null = null;
  private rawCollection: { value: CoverageCollection; expiresAt: number } | null = null;

  constructor(options: CoverageServiceOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.collector = options.collector ?? collectCoverageData;
    this.collectorOptions = options;
  }

  private evict(): void {
    const timestamp = this.now().getTime();
    for (const [id, revision] of this.revisions) {
      if (revision.expiresAt <= timestamp) this.revisions.delete(id);
    }
  }

  private async raw(): Promise<CoverageCollection> {
    const timestamp = this.now().getTime();
    if (this.rawCollection && this.rawCollection.expiresAt > timestamp)
      return this.rawCollection.value;
    if (!this.rawInFlight) {
      const collection = this.collector(this.collectorOptions);
      this.rawInFlight = withDeadline(
        collection,
        COVERAGE_REPORT_DEADLINE_MS,
        () => new CoverageCollectionUnavailableError("coverage collection deadline exceeded"),
      ).finally(() => {
        this.rawInFlight = null;
      });
    }
    const value = await this.rawInFlight;
    this.rawCollection = { value, expiresAt: timestamp + REVISION_TTL_MS };
    return value;
  }

  private async revision(options: RevisionOptions): Promise<CoverageRevision> {
    this.evict();
    if (options.snapshotId) {
      const existing = this.revisions.get(options.snapshotId);
      // A composite revision contains the complete evidence collection. The
      // report and source views may apply different presentation filters to
      // that same revision, which is what lets a source drawer stay pinned to
      // the report the operator opened.
      if (!existing) {
        throw new CoverageHttpError(409, "SNAPSHOT_EXPIRED", "Coverage snapshot expired");
      }
      if (
        options.membershipKey &&
        existing.attentionMembership?.get(options.filterKey) !== undefined &&
        existing.attentionMembership.get(options.filterKey) !==
          options.membershipKey(existing.collected)
      ) {
        throw new CoverageHttpError(409, "SNAPSHOT_EXPIRED", "Coverage snapshot expired");
      }
      if (options.membershipKey) {
        existing.attentionMembership ??= new Map();
        existing.attentionMembership.set(
          options.filterKey,
          options.membershipKey(existing.collected),
        );
      }
      return existing;
    }
    const existing = [...this.revisions.values()]
      .reverse()
      .find((revision) => revision.filterKey === options.filterKey);
    if (
      existing &&
      (!options.membershipKey ||
        existing.attentionMembership?.get(options.filterKey) ===
          options.membershipKey(existing.collected))
    )
      return existing;
    const collected = await this.raw();
    const revision: CoverageRevision = {
      snapshotId: randomUUID(),
      filterKey: options.filterKey,
      collected,
      createdAt: this.now().getTime(),
      expiresAt: this.now().getTime() + REVISION_TTL_MS,
      ...(options.membershipKey
        ? { attentionMembership: new Map([[options.filterKey, options.membershipKey(collected)]]) }
        : {}),
    };
    this.revisions.set(revision.snapshotId, revision);
    while (this.revisions.size > MAX_REVISIONS) {
      const oldest = this.revisions.keys().next().value as string | undefined;
      if (!oldest) break;
      this.revisions.delete(oldest);
    }
    return revision;
  }

  private baseMetadata(
    revision: CoverageRevision,
    now: Date,
  ): Pick<
    CoverageReport,
    | "schemaVersion"
    | "snapshotId"
    | "generatedAt"
    | "evaluatedAt"
    | "collectionStatus"
    | "collectionAgeSeconds"
    | "warnings"
    | "authorities"
  > {
    const collection = revision.collected;
    const evaluatedAt = now.toISOString();
    const generatedTime = Date.parse(collection.generatedAt);
    const age = Number.isFinite(generatedTime)
      ? Math.max(0, (now.getTime() - generatedTime) / 1000)
      : Number.POSITIVE_INFINITY;
    const warnings = [...collection.warnings];
    if (age > 120 && !warnings.includes("collector_timed_out"))
      warnings.push("collector_timed_out");
    return {
      schemaVersion: 1,
      snapshotId: revision.snapshotId,
      generatedAt: collection.generatedAt,
      evaluatedAt,
      collectionStatus: collection.collectionStatus,
      collectionAgeSeconds: age,
      warnings: unique(warnings),
      authorities: collection.authorities,
    };
  }

  private regionOrThrow(collection: CoverageCollection, regionId: string): CoverageRegion {
    const region = collection.regions.find((candidate) => candidate.key === regionId);
    if (!region) throw new CoverageHttpError(404, "REGION_NOT_FOUND", "Coverage region not found");
    return region;
  }

  private attentionMembershipKey(
    collection: CoverageCollection,
    query: Pick<CoverageReportQuery, "regionId" | "domain" | "enabled" | "assessment">,
  ): string {
    const region = collection.regions.find((candidate) => candidate.key === query.regionId);
    if (!region) return `missing-region:${query.regionId}`;
    const assessment = query.assessment ?? "operational";
    const now = this.now();
    const regionCtx = createRegionEvalContext(region, null, null);
    let integrationById: Map<string, LoadedIntegration> | null = null;
    if (query.enabled !== undefined) {
      integrationById = new Map();
      for (const integration of collection.catalog.integrations) {
        if (!integrationById.has(integration.id)) integrationById.set(integration.id, integration);
      }
    }
    const keys: string[] = [];
    for (let i = 0; i < collection.streams.length; i++) {
      const stream = collection.streams[i];
      if (!stream) continue;
      if (query.domain && stream.domain !== query.domain) continue;
      const unassigned = isUnassigned(stream);
      if (regionCtx.isUnassigned) {
        if (!unassigned) continue;
      } else if (unassigned) {
        continue;
      }
      if (query.enabled !== undefined && integrationById) {
        const enabled =
          stream.owner.kind === "service"
            ? true
            : (integrationById.get(stream.owner.id)?.enabled ?? false);
        if (enabled !== query.enabled) continue;
      }
      let rel = REL_UNKNOWN;
      if (!regionCtx.isUnassigned) {
        const bounds = stream.region.bounds;
        const hasValidBounds = bounds !== undefined && isValidWgs84Bounds(bounds);
        const isNonDateline = hasValidBounds && bounds[0] < bounds[2];
        rel = computeRegionRelationCode(
          regionCtx,
          stream.region,
          hasValidBounds ? bounds : undefined,
          hasValidBounds,
          isNonDateline,
        );
        if (rel === REL_DISJOINT) continue;
      }
      const { stream: freshened } = freshenStreamWithDeadline(stream, now);
      let attention =
        rel === REL_UNKNOWN ||
        freshened.reasons.some((reason) => reason !== "empty_observation") ||
        (freshened.freshness !== "current" && freshened.freshness !== "not-applicable");
      if (!attention && assessment !== "operational") {
        const assessed = assessUsageRights(
          streamSourceRights(freshened, collection.catalog),
          assessment,
        );
        attention =
          assessed.reasons.some((reason) => reason !== "empty_observation") ||
          assessed.status === "review-required" ||
          assessed.status === "not-permitted" ||
          assessed.status === "conditions-apply";
      }
      if (attention) keys.push(freshened.key);
    }
    keys.sort((a, b) => a.localeCompare(b));
    return JSON.stringify(keys);
  }

  async regions(query: CoverageRegionsQuery = {}): Promise<CoverageRegionsResponse> {
    const offset = validOffset(query.offset);
    if (offset > 0 && !query.snapshotId)
      throw new CoverageHttpError(400, "SNAPSHOT_REQUIRED", "A later page needs its snapshotId");
    const limit = validPage(query.limit, DEFAULT_PAGE_LIMIT);
    const filterKey = `regions:${query.search ?? ""}`;
    const revision = await this.revision({ snapshotId: query.snapshotId, filterKey });
    const now = this.now();
    const search = query.search?.toLocaleLowerCase() ?? "";
    const regions = revision.collected.regions.filter(
      (region) => !search || `${region.key} ${region.label}`.toLocaleLowerCase().includes(search),
    );
    const pageRegions = regions.slice(offset, offset + limit);
    const index =
      pageRegions.length > 0 ? buildEvaluationIndex(revision.collected, now) : undefined;
    const relationCache = index ? new Uint8Array(index.entries.length) : null;
    const combinedCache = index ? new Map<readonly StreamEntry[], CombinedEvidenceResult>() : null;
    const page = pageRegions.map((region) => {
      if (!index || !relationCache || !combinedCache) {
        throw new Error("Coverage evaluation index missing");
      }
      relationCache.fill(REL_UNCOMPUTED);
      combinedCache.clear();
      const regionCtx = createRegionEvalContext(region, relationCache, combinedCache);
      const evaluated = evaluateCapabilitiesIndexed(
        index,
        regionCtx,
        "operational",
        false,
      ).capabilities;
      const summaries = domainSummaries(evaluated);
      const domains = Object.fromEntries(
        summaries.map((item) => [item.domain, item]),
      ) as CoverageRegionsResponse["regions"][number]["domains"];
      const { sourceCount, attentionCount } = countOperationalRegionSources(index, regionCtx);
      return {
        region,
        domains,
        sourceCount,
        attentionCount,
      };
    });
    const metadata = this.baseMetadata(revision, now);
    return {
      ...metadata,
      regions: page,
      total: regions.length,
      unassignedSourceCount: revision.collected.unassignedSourceCount,
      pagination: {
        offset,
        limit,
        total: regions.length,
        hasMore: offset + page.length < regions.length,
        snapshotId: revision.snapshotId,
      },
    };
  }

  async report(query: CoverageReportQuery): Promise<CoverageReport> {
    const offset = validOffset(query.offset);
    if (offset > 0 && !query.snapshotId)
      throw new CoverageHttpError(400, "SNAPSHOT_REQUIRED", "A later page needs its snapshotId");
    const limit = validPage(query.limit, DEFAULT_PAGE_LIMIT);
    const assessment = query.assessment ?? "operational";
    const filterKey = [
      "report",
      query.regionId,
      query.domain ?? "all",
      query.attention ? "attention" : "all-status",
      query.enabled === undefined ? "all" : query.enabled ? "enabled" : "disabled",
      assessment,
    ].join(":");
    const revision = await this.revision({
      snapshotId: query.snapshotId,
      filterKey,
      ...(query.attention
        ? { membershipKey: (collection) => this.attentionMembershipKey(collection, query) }
        : {}),
    });
    const now = this.now();
    const region = this.regionOrThrow(revision.collected, query.regionId);
    const index = buildEvaluationIndex(revision.collected, now);
    const regionCtx = createRegionEvalContext(
      region,
      new Uint8Array(index.entries.length),
      new Map(),
    );
    const evaluated = evaluateCapabilitiesIndexed(index, regionCtx, assessment, true);
    // The selected candidate's rights reach the wire through the operation summary only.
    const capabilities = evaluated.capabilities.map(
      ({ operationRights: _rights, ...capability }) => capability,
    );
    const operations = evaluated.capabilities.map((capability) => ({
      operationId: capability.operationId,
      label: COVERAGE_OPERATION_LABELS[capability.operationId],
      status: capability.status,
      reasons: capability.reasons,
      evidenceKeys: capability.evidenceKeys,
      rights: capability.operationRights ?? {
        status: "review-required" as const,
        reasons: ["rights_unknown" as const],
        contributorKeys: [],
        conditions: [],
      },
    }));
    const allSources = sourceRowsForIndexed(index, regionCtx, assessment, query);
    const page = allSources.slice(offset, offset + limit);
    const metadata = this.baseMetadata(revision, now);
    const ageSeconds = metadata.collectionAgeSeconds;
    const summary = domainSummaries(capabilities);
    const policy = revision.collected.policy;
    const { gatedSources, gatedIntegrations } = countPolicyGated(
      revision.collected.catalog,
      policy,
    );
    return {
      ...metadata,
      region,
      summary,
      capabilities,
      operations,
      sources: page,
      sourcePagination: {
        offset,
        limit,
        total: allSources.length,
        hasMore: offset + page.length < allSources.length,
        snapshotId: revision.snapshotId,
      },
      totalSourceCount: allSources.length,
      unassignedSourceCount: revision.collected.unassignedSourceCount,
      assessment,
      nextDeadlineAt:
        [
          nextDeadlineAt(allSources, now),
          ...[...evaluated.runtimeEvidence.values()].map((evidence) => evidence.validUntil),
        ]
          .filter((value): value is string => value !== null && Date.parse(value) > now.getTime())
          .sort()[0] ?? null,
      policy: {
        effectiveSourcePolicy: policy
          ? policy.allowNonCommercial && policy.allowGreyArea
            ? "permissive"
            : "restricted"
          : "unknown",
        gatedSourceCount: gatedSources,
        gatedIntegrationCount: gatedIntegrations,
      },
      collectionAgeSeconds: ageSeconds,
    };
  }

  async source(query: CoverageSourceQuery): Promise<CoverageSourceDetail> {
    const assessment = query.assessment ?? "operational";
    const filterKey = `source:${query.regionId}:${query.key}:${assessment}`;
    const revision = await this.revision({ snapshotId: query.snapshotId, filterKey });
    const now = this.now();
    const region = this.regionOrThrow(revision.collected, query.regionId);
    const original = revision.collected.streams.find((stream) => stream.key === query.key);
    if (!original) {
      throw new CoverageHttpError(404, "SOURCE_NOT_FOUND", "Coverage source not found");
    }
    const regionCtx = createRegionEvalContext(region, null, null);
    const unassigned = isUnassigned(original);
    let relationCode = REL_UNKNOWN;
    if (regionCtx.isUnassigned) {
      if (!unassigned) {
        throw new CoverageHttpError(404, "SOURCE_NOT_FOUND", "Coverage source not found");
      }
    } else {
      if (unassigned) {
        throw new CoverageHttpError(404, "SOURCE_NOT_FOUND", "Coverage source not found");
      }
      const bounds = original.region.bounds;
      const hasValidBounds = bounds !== undefined && isValidWgs84Bounds(bounds);
      const isNonDateline = hasValidBounds && bounds[0] < bounds[2];
      relationCode = computeRegionRelationCode(
        regionCtx,
        original.region,
        hasValidBounds ? bounds : undefined,
        hasValidBounds,
        isNonDateline,
      );
      if (relationCode === REL_DISJOINT) {
        throw new CoverageHttpError(404, "SOURCE_NOT_FOUND", "Coverage source not found");
      }
    }
    const { stream: evidence, deadline } = freshenStreamWithDeadline(original, now);
    const rights = streamSourceRights(evidence, revision.collected.catalog);
    const integration =
      evidence.owner.kind === "integration"
        ? revision.collected.catalog.integrations.find((item) => item.id === evidence.owner.id)
        : undefined;
    const enabled = evidence.owner.kind === "service" ? true : (integration?.enabled ?? false);
    const name = rights[0]?.name ?? evidence.region.label ?? evidence.sourceId;
    const row = buildSourceRow(
      evidence,
      deadline,
      relationNameFromCode(relationCode),
      rights,
      name,
      integration,
      enabled,
      assessment,
    );
    const provider = revision.collected.catalog.providers.find(
      (candidate) =>
        evidence.owner.kind === "integration" &&
        candidate.integrationId === evidence.owner.id &&
        candidate.sourceIds.includes(evidence.attributionSourceId ?? evidence.sourceId),
    );
    let runtime: RuntimeEvidence | undefined;
    if (provider) runtime = providerRuntime(provider, revision.collected, now).evidence;
    const metadata = this.baseMetadata(revision, now);
    return {
      ...metadata,
      source: row,
      evidence,
      ...(runtime ? { runtime } : {}),
      rights,
      lineage: rights.map((right) => ({
        fromKey: right.key,
        toKey: evidence.key,
        relation: "declared contributor",
      })),
      recentAttempts: [{ ...evidence.attempt, key: evidence.key }].slice(0, 20),
      warnings: metadata.warnings,
    };
  }

  /** Test/diagnostic hook; no report endpoint exposes raw revisions. */
  revisionStats(): { count: number; rawCached: boolean } {
    this.evict();
    return { count: this.revisions.size, rawCached: this.rawCollection !== null };
  }
}

export function createCoverageService(options: CoverageServiceOptions = {}): CoverageService {
  return new CoverageService(options);
}
