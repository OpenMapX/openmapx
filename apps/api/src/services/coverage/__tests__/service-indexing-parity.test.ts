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
  type CoverageSourceRow,
  evaluateCapabilityCandidates,
  evaluateFreshness,
  type FreshnessStatus,
  type RightsAssessmentSummary,
  type RightsEvidence,
  type RuntimeEvidence,
  type RuntimeStatus,
  relateRegions,
  type StreamEvidence,
  type UsageAssessment,
} from "@openmapx/core/coverage";
import type { LoadedIntegration } from "@openmapx/integration-framework";
import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.BETTER_AUTH_SECRET ||= "coverage-service-parity-test-secret";
});

import {
  COVERAGE_OPERATION_LABELS,
  type CoverageCatalog,
  type CoverageProviderDescriptor,
  OPERATION_DEFINITIONS,
} from "../catalog.js";
import {
  type CoverageCollection,
  freshenStream,
  freshnessUsable,
  isUnassigned,
  runtimeForProvider,
  streamSourceRights,
} from "../collect.js";
import { CoverageHttpError, type CoverageReportQuery, createCoverageService } from "../service.js";

const LIVE_OPERATIONS: ReadonlySet<CoverageDomainOperationId> = new Set([
  "ev.charger-availability",
  "parking.occupancy",
  "fuel.prices",
  "cameras.images",
]);

const PASSIVE_HEALTH_MAX_AGE_MS = 300_000;

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

function refRegionRelation(
  region: CoverageRegion,
  stream: StreamEvidence,
): StreamEvidence["region"]["relation"] {
  if (region.key === "unassigned") return "unknown";
  return relateRegions(region, stream.region).relation;
}

function refStreamIncluded(region: CoverageRegion, stream: StreamEvidence): boolean {
  if (region.key === "unassigned") return isUnassigned(stream);
  const hasScope = stream.region.keys.length > 0 || stream.region.bounds !== undefined;
  if (!hasScope) return false;
  return refRegionRelation(region, stream) !== "disjoint";
}

function refRelationRank(relation: StreamEvidence["region"]["relation"]): number {
  return { exact: 5, contains: 4, intersects: 3, unknown: 2, disjoint: 1 }[relation];
}

function refFreshnessRank(freshness: FreshnessStatus): number {
  return { current: 5, stale: 4, expired: 3, unknown: 2, "not-applicable": 1 }[freshness];
}

function refCombinedEvidence(streams: readonly StreamEvidence[], region: CoverageRegion) {
  const related = streams.map((stream) => ({
    stream,
    relation: refRegionRelation(region, stream),
  }));
  const partial = (stream: StreamEvidence) => (stream.reasons.includes("source_partial") ? 1 : 0);
  const ranked = [...related].sort(
    (a, b) =>
      refRelationRank(b.relation) - refRelationRank(a.relation) ||
      refFreshnessRank(b.stream.freshness) - refFreshnessRank(a.stream.freshness) ||
      partial(a.stream) - partial(b.stream) ||
      a.stream.key.localeCompare(b.stream.key),
  );
  const best =
    ranked.find(
      ({ stream, relation }) =>
        relation !== "disjoint" &&
        stream.publication.active === true &&
        (stream.presence === "present" || stream.presence === "empty") &&
        freshnessUsable(stream),
    ) ?? ranked[0];
  return {
    keys: best ? [best.stream.key] : [],
    presence:
      best?.stream.publication.active === true
        ? best.stream.presence
        : best?.stream.publication.active === false
          ? ("not-configured" as const)
          : ("unknown" as const),
    relation: best?.relation ?? ("unknown" as const),
    freshness: best?.stream.freshness ?? ("unknown" as const),
    freshnessUsable: best ? freshnessUsable(best.stream) : false,
    reasons: unique([
      ...(best?.stream.reasons ?? (["no_publication_evidence"] as CoverageReasonCode[])),
      ...(best?.stream.region.basis === "declared" ? (["declared_only"] as const) : []),
      ...(best?.relation === "unknown" ? (["region_unknown"] as const) : []),
      ...(best?.relation === "disjoint" ? (["source_disjoint"] as const) : []),
    ]),
  };
}

function refCombineRequired(
  groups: readonly (readonly StreamEvidence[])[],
  region: CoverageRegion,
) {
  const evaluations = groups.map((group) => refCombinedEvidence(group, region));
  const presence = evaluations.some((item) => item.presence === "not-configured")
    ? ("not-configured" as const)
    : evaluations.some((item) => item.presence === "unknown")
      ? ("unknown" as const)
      : evaluations.some((item) => item.presence === "present")
        ? ("present" as const)
        : evaluations.some((item) => item.presence === "empty")
          ? ("empty" as const)
          : ("unknown" as const);
  const relation = evaluations.some((item) => item.relation === "disjoint")
    ? ("disjoint" as const)
    : evaluations.some((item) => item.relation === "unknown")
      ? ("unknown" as const)
      : evaluations.some((item) => item.relation === "intersects")
        ? ("intersects" as const)
        : evaluations.some((item) => item.relation === "contains")
          ? ("contains" as const)
          : ("exact" as const);
  const freshness = evaluations.some((item) => item.freshness === "unknown")
    ? ("unknown" as const)
    : evaluations.some((item) => item.freshness === "expired")
      ? ("expired" as const)
      : evaluations.some((item) => item.freshness === "stale")
        ? ("stale" as const)
        : evaluations.every((item) => item.freshness === "not-applicable")
          ? ("not-applicable" as const)
          : ("current" as const);
  return {
    keys: evaluations.flatMap((item) => item.keys),
    presence,
    relation,
    freshness,
    freshnessUsable: evaluations.length > 0 && evaluations.every((item) => item.freshnessUsable),
    reasons: unique([
      ...evaluations.flatMap((item) => item.reasons),
      ...groups.flatMap((group) =>
        group.length === 0 ? (["no_publication_evidence"] as CoverageReasonCode[]) : [],
      ),
    ]),
  };
}

function refEvidenceForProvider(
  provider: CoverageProviderDescriptor,
  operationId: CoverageDomainOperationId,
  streams: readonly StreamEvidence[],
): StreamEvidence[] {
  const byKey = (key: string) => streams.filter((s) => s.key === key);
  const catalogForProvider = () =>
    streams.filter(
      (s) =>
        s.owner.kind === "integration" &&
        s.owner.id === provider.integrationId &&
        s.stream === "catalog",
    );
  if (operationId === "pois.search") {
    if (provider.integrationId === "poi-overture" && provider.providerId === "overture") {
      return byKey("service:data-manager:overture-places");
    }
    if (provider.integrationId === "search" && provider.providerId === "osm-search") {
      return byKey("service:data-manager:osm-search");
    }
    return catalogForProvider();
  }
  if (operationId === "pois.overture-enrichment") {
    return provider.integrationId === "poi-overture" && provider.providerId === "overture"
      ? byKey("service:data-manager:overture-places")
      : catalogForProvider();
  }
  if (operationId === "traffic.flow" || operationId === "traffic.road-conditions") {
    return catalogForProvider();
  }
  if (operationId === "traffic.traffic-aware-routing") return byKey("traffic:graph");
  if (provider.kind === "data-source") {
    const wanted = new Set(provider.sourceIds);
    const domain = operationId.split(".")[0];
    const matches = streams.filter(
      (s) =>
        s.owner.kind === "integration" &&
        s.owner.id === provider.integrationId &&
        s.domain === domain &&
        wanted.has(s.attributionSourceId ?? s.sourceId) &&
        s.stream === (LIVE_OPERATIONS.has(operationId) ? "live" : "static"),
    );
    return matches.length > 0
      ? matches
      : streams.filter(
          (s) =>
            s.owner.kind === "integration" &&
            s.owner.id === provider.integrationId &&
            s.domain === domain &&
            s.stream === "catalog",
        );
  }
  if (provider.kind === "transit") {
    if (
      provider.integrationId === "transit-motis" &&
      provider.providerId === "transit-motis-local"
    ) {
      return streams.filter(
        (s) =>
          s.owner.kind === "service" && s.owner.id === "data-manager" && s.stream === "schedule",
      );
    }
    return catalogForProvider();
  }
  if (provider.kind === "realtime" || provider.kind === "geocoding") return catalogForProvider();
  return [];
}

function refRightsForStreams(
  streams: readonly StreamEvidence[],
  catalog: CoverageCatalog,
): RightsEvidence[] {
  const records = streams.flatMap((stream): RightsEvidence[] => {
    const rights = streamSourceRights(stream, catalog);
    return rights.length > 0
      ? rights
      : [
          {
            key: `unknown:${stream.key}`,
            qualifiedDatasetKey: stream.key,
            owner: stream.owner,
            sourceId: stream.attributionSourceId ?? stream.sourceId,
            commercialUse: "unknown",
            redistribution: { sourceData: "unknown", derivedData: "unknown" },
            usageConditions: [],
            lineageKnown: false,
          },
        ];
  });
  return [...new Map(records.map((record) => [record.key, record])).values()];
}

function refPolicyExcluded(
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

function refBindingFor(
  provider: CoverageProviderDescriptor,
  collection: CoverageCollection,
): CapabilityCandidate["binding"] {
  const integration = collection.catalog.integrations.find((i) => i.id === provider.integrationId);
  if (!integration) return "unknown";
  if (!(integration.manifest.requires ?? []).some((req) => !req.optional)) return "not-required";
  return collection.requirementStates?.get(integration.id) ?? "unknown";
}

function refProviderRuntime(
  provider: CoverageProviderDescriptor,
  collection: CoverageCollection,
  now: Date,
): { status: RuntimeStatus; reason?: CoverageReasonCode; evidence?: RuntimeEvidence } {
  const runtime = runtimeForProvider(provider, collection, now);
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
            validUntil: new Date(
              Date.parse(runtime.observedAt) + (runtime.maxAgeMs ?? PASSIVE_HEALTH_MAX_AGE_MS),
            ).toISOString(),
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

function refEvaluateCapabilities(
  collection: CoverageCollection,
  region: CoverageRegion,
  assessment: UsageAssessment,
  now: Date,
) {
  const runtimeEvidence = new Map<string, RuntimeEvidence>();
  const capabilities = OPERATION_DEFINITIONS.map((definition) => {
    let providers = collection.catalog.providers.filter(
      (p) => p.supports[definition.id] !== undefined,
    );
    if (definition.id === "ev.route-planning") {
      providers = providers.filter((p) => p.kind === "data-source" || p.kind === "routing");
    }
    const candidates: CapabilityCandidate[] = [];
    const buildSingle = (provider: CoverageProviderDescriptor) => {
      const rawGroup = refEvidenceForProvider(provider, definition.id, collection.streams);
      const allowed = rawGroup.filter(
        (s) => !refPolicyExcluded(streamSourceRights(s, collection.catalog), collection.policy),
      );
      const fresh = (allowed.length > 0 ? allowed : rawGroup).map((s) => freshenStream(s, now));
      const combined = refCombinedEvidence(fresh, region);
      const rights = refRightsForStreams(
        fresh.filter((s) => combined.keys.includes(s.key)),
        collection.catalog,
      );
      const runtime = refProviderRuntime(provider, collection, now);
      const reasons = [...combined.reasons];
      if (runtime.reason) reasons.push(runtime.reason);
      if (refPolicyExcluded(rights, collection.policy)) reasons.push("policy_excluded");
      return {
        candidate: {
          id: provider.candidateId,
          providerId: provider.providerId,
          label: provider.label,
          enabled: provider.enabled,
          operationSupported: provider.supports[definition.id] ?? ("unknown" as const),
          binding: refBindingFor(provider, collection),
          runtime: runtime.status,
          presence: combined.presence,
          regionRelation: combined.relation,
          freshness: combined.freshness,
          freshnessUsable: combined.freshnessUsable,
          requiredEvidenceKeys: combined.keys,
          reasons: unique(reasons),
          ...(rights.length === 0 ? { optionalReasons: ["rights_unknown" as const] } : {}),
        },
        runtime: runtime.evidence,
      };
    };

    if (definition.id === "ev.route-planning") {
      const routingProviders = providers.filter(
        (p) => p.kind === "routing" && p.supports[definition.id] === true,
      );
      const chargerProviders = providers.filter(
        (p) => p.kind === "data-source" && p.supports[definition.id] === true,
      );
      if (routingProviders.length > 0 && chargerProviders.length > 0) {
        for (const routing of routingProviders) {
          for (const charger of chargerProviders) {
            const chargerWanted = new Set(charger.sourceIds);
            const evStatic = collection.streams.filter(
              (s) =>
                s.domain === "ev" &&
                s.stream === "static" &&
                s.owner.kind === "integration" &&
                s.owner.id === charger.integrationId &&
                chargerWanted.has(s.attributionSourceId ?? s.sourceId),
            );
            const routeEv = refEvidenceForProvider(
              routing,
              "addresses.forward-search",
              collection.streams,
            );
            const freshGroups = [evStatic, routeEv].map((g) => g.map((s) => freshenStream(s, now)));
            const combined = refCombineRequired(freshGroups, region);
            const rRt = refProviderRuntime(routing, collection, now);
            const cRt = refProviderRuntime(charger, collection, now);
            const combineBinding = (
              l: CapabilityCandidate["binding"],
              r: CapabilityCandidate["binding"],
            ): CapabilityCandidate["binding"] =>
              l === "missing" || r === "missing"
                ? "missing"
                : l === "unknown" || r === "unknown"
                  ? "unknown"
                  : l === "resolved" || r === "resolved"
                    ? "resolved"
                    : "not-required";
            const combineRt = (l: RuntimeStatus, r: RuntimeStatus): RuntimeStatus =>
              l === "down" || r === "down"
                ? "down"
                : l === "unconfigured" || r === "unconfigured"
                  ? "unconfigured"
                  : l === "unknown" || r === "unknown"
                    ? "unknown"
                    : l === "degraded" || r === "degraded"
                      ? "degraded"
                      : "up";
            const rights = refRightsForStreams(freshGroups.flat(), collection.catalog);
            candidates.push({
              id: `${routing.candidateId}+charger:${charger.candidateId}`.slice(0, 512),
              providerId: `${routing.providerId}+${charger.providerId}`.slice(0, 256),
              label: `${routing.label} + ${charger.label}`.slice(0, 512),
              enabled: routing.enabled && charger.enabled,
              operationSupported: true,
              binding: combineBinding(
                refBindingFor(routing, collection),
                refBindingFor(charger, collection),
              ),
              runtime: combineRt(rRt.status, cRt.status),
              presence: combined.presence,
              regionRelation: combined.relation,
              freshness: combined.freshness,
              freshnessUsable: combined.freshnessUsable,
              requiredEvidenceKeys: combined.keys,
              reasons: unique([
                ...combined.reasons,
                ...(rRt.reason ? [rRt.reason] : []),
                ...(cRt.reason ? [cRt.reason] : []),
              ]),
              ...(rights.length === 0 ? { optionalReasons: ["rights_unknown" as const] } : {}),
            });
            if (rRt.evidence) runtimeEvidence.set(routing.candidateId, rRt.evidence);
            if (cRt.evidence) runtimeEvidence.set(charger.candidateId, cRt.evidence);
          }
        }
      } else {
        for (const provider of providers) {
          const built = buildSingle(provider);
          candidates.push({
            ...built.candidate,
            operationSupported: false,
            reasons: unique([...built.candidate.reasons, "operation_unsupported"]),
          });
          if (built.runtime) runtimeEvidence.set(provider.candidateId, built.runtime);
        }
      }
    } else {
      for (const provider of providers) {
        const built = buildSingle(provider);
        candidates.push(built.candidate);
        if (built.runtime) runtimeEvidence.set(provider.candidateId, built.runtime);
      }
    }

    if (candidates.length === 0) {
      candidates.push({
        id: `missing:${definition.id}`,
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
      });
    }

    const rights = refRightsForStreams(
      candidates.flatMap((c) =>
        collection.streams.filter((s) => c.requiredEvidenceKeys.includes(s.key)),
      ),
      collection.catalog,
    );
    const policyState =
      collection.policy === null
        ? "unknown"
        : refPolicyExcluded(rights, collection.policy)
          ? "excluded"
          : "allowed";
    const result = evaluateCapabilityCandidates({
      operationId: definition.id,
      domain: definition.domain,
      candidates,
      policyState,
    });
    const rank: Record<CapabilityStatus, number> = {
      operational: 4,
      limited: 3,
      unknown: 2,
      unavailable: 1,
    };
    const selected = [...result.candidates].sort((a, b) => rank[b.status] - rank[a.status])[0];
    const selectedRights = refRightsForStreams(
      collection.streams.filter((s) => selected?.requiredEvidenceKeys.includes(s.key)),
      collection.catalog,
    );
    const operationRights: RightsAssessmentSummary = assessUsageRights(selectedRights, assessment);
    return { ...result, operationRights };
  });
  return { capabilities, runtimeEvidence };
}

function refDomainSummary(domain: CoverageDomain, capabilities: readonly CapabilityResult[]) {
  const selected = capabilities.filter((c) => c.domain === domain);
  const counts = {
    operational: selected.filter((i) => i.status === "operational").length,
    limited: selected.filter((i) => i.status === "limited").length,
    unavailable: selected.filter((i) => i.status === "unavailable").length,
    unknown: selected.filter((i) => i.status === "unknown").length,
  };
  const status: CapabilityStatus =
    selected.length > 0 && counts.operational === selected.length
      ? "operational"
      : counts.operational > 0 || counts.limited > 0
        ? "limited"
        : counts.unknown > 0
          ? "unknown"
          : "unavailable";
  return {
    domain,
    status,
    ...counts,
    attention: selected.filter((i) => i.status !== "operational").length,
    reasons: unique(selected.flatMap((i) => i.reasons)),
  };
}

function refNeedsAttention(row: CoverageSourceRow): boolean {
  return (
    row.reasons.some((reason) => reason !== "empty_observation") ||
    !["current", "not-applicable"].includes(row.freshness) ||
    ["review-required", "not-permitted", "conditions-apply"].includes(row.rights.status)
  );
}

function refSourceRow(
  stream: StreamEvidence,
  region: CoverageRegion,
  catalog: CoverageCatalog,
  assessment: UsageAssessment,
  now: Date,
): CoverageSourceRow {
  const relation = refRegionRelation(region, stream);
  const rights = streamSourceRights(stream, catalog);
  const integration =
    stream.owner.kind === "integration"
      ? catalog.integrations.find((item) => item.id === stream.owner.id)
      : undefined;
  const enabled = stream.owner.kind === "service" ? true : (integration?.enabled ?? false);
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
    name: rights[0]?.name ?? stream.region.label ?? stream.sourceId,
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
    freshnessDeadline: evaluateFreshness({
      now: now.getTime(),
      presence: stream.presence,
      activeVersion: stream.publication.version,
      lastSuccessfulCheckAt: stream.lastSuccessfulCheckAt,
      lastSuccessfullyCheckedVersion: stream.lastSuccessfullyCheckedVersion,
      upstreamAsOf: stream.upstreamAsOf,
      expiresAt: stream.expiresAt,
      policy: stream.policy,
    }).deadline,
    rights: assessed,
    reasons,
    correctiveLinks,
  };
}

function refSourceRowsFor(
  collection: CoverageCollection,
  region: CoverageRegion,
  assessment: UsageAssessment,
  now: Date,
  query: Pick<CoverageReportQuery, "domain" | "attention" | "enabled"> = {},
): CoverageSourceRow[] {
  return collection.streams
    .filter((s) => refStreamIncluded(region, s) && (!query.domain || s.domain === query.domain))
    .map((s) => refSourceRow(freshenStream(s, now), region, collection.catalog, assessment, now))
    .filter((row) => {
      if (query.domain && row.domain !== query.domain) return false;
      if (query.attention && !refNeedsAttention(row)) return false;
      if (query.enabled !== undefined && row.enabled !== query.enabled) return false;
      return true;
    })
    .sort((a, b) => a.key.localeCompare(b.key));
}

function normalizeJson<T>(value: T): T {
  const clone = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
  if (typeof clone.snapshotId === "string") clone.snapshotId = "<snapshot>";
  if (clone.pagination && typeof clone.pagination === "object") {
    const p = clone.pagination as Record<string, unknown>;
    if (typeof p.snapshotId === "string") p.snapshotId = "<snapshot>";
  }
  if (clone.sourcePagination && typeof clone.sourcePagination === "object") {
    const p = clone.sourcePagination as Record<string, unknown>;
    if (typeof p.snapshotId === "string") p.snapshotId = "<snapshot>";
  }
  return clone as T;
}

const FIXED_NOW = new Date("2026-09-10T12:00:00.000Z");

function makeFixture(options: {
  policy: CoverageCollection["policy"];
  evConjunction?: boolean;
}): CoverageCollection {
  const generatedAt = "2026-09-10T11:59:30.000Z";
  const checkedAt = "2026-09-10T11:59:00.000Z";
  const futureStale = "2026-09-11T12:00:00.000Z";
  const pastStale = "2026-09-10T11:00:00.000Z";
  const futureExpire = "2026-09-12T12:00:00.000Z";
  const pastExpire = "2026-09-10T11:30:00.000Z";

  const regions: CoverageRegion[] = [
    {
      key: "extract:de-bw",
      label: "Baden-Wuerttemberg",
      kind: "extract",
      aliases: ["bw-alias"],
      bounds: [7.5, 47.5, 10.5, 49.8],
    },
    {
      key: "country:DE",
      label: "Germany",
      kind: "country",
      bounds: [5.8, 47.2, 15.1, 55.1],
    },
    {
      key: "country:FJ",
      label: "Fiji (dateline)",
      kind: "country",
      bounds: [176.5, -20.0, -178.0, -15.5],
    },
    {
      key: "extract:no-bounds",
      label: "No bounds extract",
      kind: "extract",
    },
    {
      key: "extract:invalid-bounds",
      label: "Invalid bounds extract",
      kind: "extract",
      bounds: [200, 10, 10, 20],
    },
    {
      key: "unassigned",
      label: "Region not specified",
      kind: "unassigned",
    },
  ];

  const makeInt = (id: string, enabled: boolean, requiresRequired = false): LoadedIntegration => ({
    id,
    manifest: {
      id,
      domains: ["transit"],
      requires: requiresRequired ? [{ capability: "db", optional: false }] : [],
      healthCheckIntervalMs: 60_000,
      dataSources: [],
    } as unknown as LoadedIntegration["manifest"],
    config: {},
    directory: "/fixture",
    isBuiltIn: true,
    enabled,
    providers: new Map(),
    strings: {},
    loadState: "loaded",
    shutdownHandlers: [],
  });

  const integrations: LoadedIntegration[] = [
    makeInt("poi-overture", true),
    makeInt("search", true),
    makeInt("transit-motis", true),
    makeInt("router-a", true, true),
    makeInt("router-b", true, true),
    makeInt("charger-a", true),
    makeInt("charger-b", true),
    makeInt("parking-nc", true),
    makeInt("fuel-grey", true),
    makeInt("cam-disabled", false),
    makeInt("traffic-live", true),
    makeInt("geo-world", true),
  ];

  const rights: RightsEvidence[] = [
    {
      key: "rights:poi-overture:overture",
      qualifiedDatasetKey: "poi-overture:overture",
      owner: { kind: "service", id: "data-manager" },
      sourceId: "overture",
      name: "Overture Places",
      commercialUse: "yes",
      redistribution: { sourceData: "yes", derivedData: "yes" },
      usageConditions: [],
      lineageKnown: true,
    },
    {
      key: "rights:charger-a:ocm",
      qualifiedDatasetKey: "charger-a:ocm",
      owner: { kind: "integration", id: "charger-a" },
      sourceId: "ocm",
      name: "Open Charge Map",
      commercialUse: "yes",
      redistribution: { sourceData: "conditional", derivedData: "yes" },
      usageConditions: ["Share-alike attribution"],
      lineageKnown: true,
    },
    {
      key: "rights:charger-b:private",
      qualifiedDatasetKey: "charger-b:private",
      owner: { kind: "integration", id: "charger-b" },
      sourceId: "private-ev",
      name: "Private EV",
      commercialUse: "no",
      redistribution: { sourceData: "no", derivedData: "no" },
      usageConditions: ["Non-commercial only"],
      lineageKnown: true,
    },
    {
      key: "rights:parking-nc:park-a",
      qualifiedDatasetKey: "parking-nc:park-a",
      owner: { kind: "integration", id: "parking-nc" },
      sourceId: "park-a",
      name: "Park Non-Commercial",
      commercialUse: "no",
      redistribution: { sourceData: "no", derivedData: "yes" },
      usageConditions: [],
      lineageKnown: true,
    },
    {
      key: "rights:parking-nc:park-b",
      qualifiedDatasetKey: "parking-nc:park-b",
      owner: { kind: "integration", id: "parking-nc" },
      sourceId: "park-b",
      name: "Park Commercial",
      commercialUse: "yes",
      redistribution: { sourceData: "yes", derivedData: "yes" },
      usageConditions: [],
      lineageKnown: true,
    },
    {
      key: "rights:fuel-grey:fuel-src",
      qualifiedDatasetKey: "fuel-grey:fuel-src",
      owner: { kind: "integration", id: "fuel-grey" },
      sourceId: "fuel-src",
      name: "Fuel Grey",
      commercialUse: "unknown",
      redistribution: { sourceData: "unknown", derivedData: "unknown" },
      usageConditions: [],
      lineageKnown: false,
    },
    {
      key: "rights:geo-world:geo",
      qualifiedDatasetKey: "geo-world:geo",
      owner: { kind: "integration", id: "geo-world" },
      sourceId: "geo",
      name: "World Geocoder",
      commercialUse: "yes",
      redistribution: { sourceData: "yes", derivedData: "yes" },
      usageConditions: [],
      lineageKnown: true,
    },
  ];

  const providers: CoverageProviderDescriptor[] = [
    {
      candidateId: "poi-overture:poi-search:overture",
      integrationId: "poi-overture",
      providerId: "overture",
      label: "Overture",
      kind: "poi-search",
      enabled: true,
      sourceIds: ["overture"],
      provider: {},
      supports: { "pois.search": true, "pois.overture-enrichment": true },
    },
    {
      candidateId: "search:poi-search:osm-search",
      integrationId: "search",
      providerId: "osm-search",
      label: "OSM Search",
      kind: "poi-search",
      enabled: true,
      sourceIds: ["osm-search"],
      provider: {},
      supports: { "pois.search": true, "pois.overture-enrichment": false },
    },
    {
      candidateId: "transit-motis:transit:transit-motis-local",
      integrationId: "transit-motis",
      providerId: "transit-motis-local",
      label: "MOTIS Local",
      kind: "transit",
      enabled: true,
      sourceIds: ["transitous"],
      provider: {},
      supports: {
        "transit.stop-search": true,
        "transit.departures": true,
        "transit.journey-planning": true,
      },
    },
    {
      candidateId: "router-a:routing:valhalla",
      integrationId: "router-a",
      providerId: "valhalla",
      label: "Valhalla",
      kind: "routing",
      enabled: true,
      sourceIds: ["osm"],
      provider: {},
      supports: { "ev.route-planning": true, "traffic.traffic-aware-routing": true },
    },
    {
      candidateId: "router-b:routing:osrm",
      integrationId: "router-b",
      providerId: "osrm",
      label: "OSRM",
      kind: "routing",
      enabled: true,
      sourceIds: ["osm"],
      provider: {},
      supports: { "ev.route-planning": true, "traffic.traffic-aware-routing": false },
    },
    ...(options.evConjunction !== false
      ? [
          {
            candidateId: "charger-a:data-source:ocm",
            integrationId: "charger-a",
            providerId: "ocm",
            label: "OCM Chargers",
            kind: "data-source" as const,
            enabled: true,
            sourceIds: ["ocm"],
            provider: {},
            supports: {
              "ev.charger-discovery": true,
              "ev.charger-availability": true,
              "ev.route-planning": true,
            },
          },
          {
            candidateId: "charger-b:data-source:private",
            integrationId: "charger-b",
            providerId: "private",
            label: "Private Chargers",
            kind: "data-source" as const,
            enabled: true,
            sourceIds: ["private-ev"],
            provider: {},
            supports: {
              "ev.charger-discovery": true,
              "ev.charger-availability": true,
              "ev.route-planning": true,
            },
          },
        ]
      : []),
    {
      candidateId: "parking-nc:data-source:park",
      integrationId: "parking-nc",
      providerId: "park",
      label: "Parking",
      kind: "data-source",
      enabled: true,
      sourceIds: ["park-a", "park-b"],
      provider: {},
      supports: { "parking.facility-discovery": true, "parking.occupancy": true },
    },
    {
      candidateId: "fuel-grey:data-source:fuel",
      integrationId: "fuel-grey",
      providerId: "fuel",
      label: "Fuel",
      kind: "data-source",
      enabled: true,
      sourceIds: ["fuel-src"],
      provider: {},
      supports: { "fuel.station-discovery": true, "fuel.prices": true },
    },
    {
      candidateId: "cam-disabled:data-source:cam",
      integrationId: "cam-disabled",
      providerId: "cam",
      label: "Cameras",
      kind: "data-source",
      enabled: false,
      sourceIds: ["cam-src"],
      provider: {},
      supports: { "cameras.discovery": true, "cameras.images": true },
    },
    {
      candidateId: "traffic-live:road-conditions:rc",
      integrationId: "traffic-live",
      providerId: "rc",
      label: "Traffic Live",
      kind: "road-conditions",
      enabled: true,
      sourceIds: ["rc-src"],
      provider: {},
      supports: { "traffic.flow": true, "traffic.road-conditions": true },
    },
    {
      candidateId: "geo-world:geocoding:geo",
      integrationId: "geo-world",
      providerId: "geo",
      label: "Geocoder",
      kind: "geocoding",
      enabled: true,
      sourceIds: ["geo"],
      provider: {},
      supports: { "addresses.forward-search": true, "addresses.reverse-geocoding": true },
    },
  ];

  const baseStream = (
    overrides: Partial<StreamEvidence> & Pick<StreamEvidence, "key">,
  ): StreamEvidence => ({
    owner: { kind: "integration", id: "geo-world" },
    sourceId: "geo",
    stream: "catalog",
    domain: "addresses",
    observedAt: generatedAt,
    evidenceVersion: 1,
    presence: "present",
    region: {
      keys: ["country:DE"],
      bounds: [5.8, 47.2, 15.1, 55.1],
      basis: "published-region",
      relation: "unknown",
    },
    publication: { version: "v1", publishedAt: checkedAt, active: true },
    attempt: { at: checkedAt, outcome: "succeeded" },
    lastSuccessfulCheckAt: checkedAt,
    lastSuccessfullyCheckedVersion: "v1",
    upstreamAsOf: checkedAt,
    expiresAt: null,
    policy: {
      basis: "test",
      staleAt: futureStale,
      expiresAt: futureExpire,
      version: "v1",
      provenance: "test",
    },
    freshness: "current",
    reasons: [],
    ...overrides,
  });

  const streams: StreamEvidence[] = [
    baseStream({
      key: "service:data-manager:overture-places",
      owner: { kind: "service", id: "data-manager" },
      sourceId: "overture",
      stream: "static",
      domain: "pois",
      region: {
        keys: ["bw-alias"],
        bounds: [7.5, 47.5, 10.5, 49.8],
        basis: "published-region",
        relation: "unknown",
      },
    }),
    baseStream({
      key: "service:data-manager:osm-search",
      owner: { kind: "service", id: "data-manager" },
      sourceId: "osm-search",
      stream: "static",
      domain: "pois",
      region: {
        keys: [],
        bounds: [5.0, 47.0, 16.0, 56.0],
        basis: "published-region",
        relation: "unknown",
      },
    }),
    baseStream({
      key: "traffic:graph",
      owner: { kind: "service", id: "data-manager" },
      sourceId: "traffic-graph",
      stream: "traffic-graph",
      domain: "traffic",
      region: {
        keys: ["country:DE", "extract:de-bw"],
        bounds: [5.8, 47.2, 15.1, 55.1],
        basis: "published-region",
        relation: "unknown",
      },
      policy: {
        basis: "live",
        staleAt: pastStale,
        expiresAt: futureExpire,
        version: "v1",
        provenance: "test",
      },
    }),
    baseStream({
      key: "service:data-manager:schedule:de",
      owner: { kind: "service", id: "data-manager" },
      sourceId: "transitous-de",
      stream: "schedule",
      domain: "transit",
      region: {
        keys: ["country:DE"],
        bounds: [5.8, 47.2, 15.1, 55.1],
        basis: "published-region",
        relation: "unknown",
      },
    }),
    baseStream({
      key: "service:data-manager:schedule:bw-partial",
      owner: { kind: "service", id: "data-manager" },
      sourceId: "transitous-bw",
      stream: "schedule",
      domain: "transit",
      region: {
        keys: ["extract:de-bw"],
        bounds: [7.5, 47.5, 10.5, 49.8],
        basis: "declared",
        relation: "unknown",
      },
      reasons: ["source_partial"],
    }),
    baseStream({
      key: "service:data-manager:schedule:fiji",
      owner: { kind: "service", id: "data-manager" },
      sourceId: "transitous-fj",
      stream: "schedule",
      domain: "transit",
      region: {
        keys: [],
        bounds: [175.0, -21.0, -177.0, -15.0],
        basis: "published-region",
        relation: "unknown",
      },
    }),
    baseStream({
      key: "integration:charger-a:ev:static:bw",
      owner: { kind: "integration", id: "charger-a" },
      sourceId: "ocm-feed",
      attributionSourceId: "ocm",
      stream: "static",
      domain: "ev",
      region: {
        keys: ["extract:de-bw"],
        bounds: [7.5, 47.5, 10.5, 49.8],
        basis: "published-region",
        relation: "unknown",
      },
    }),
    baseStream({
      key: "integration:charger-a:ev:live:bw",
      owner: { kind: "integration", id: "charger-a" },
      sourceId: "ocm-live",
      attributionSourceId: "ocm",
      stream: "live",
      domain: "ev",
      region: {
        keys: ["extract:de-bw"],
        bounds: [7.5, 47.5, 10.5, 49.8],
        basis: "published-region",
        relation: "unknown",
      },
      expiresAt: pastExpire,
    }),
    baseStream({
      key: "integration:charger-b:ev:static:de",
      owner: { kind: "integration", id: "charger-b" },
      sourceId: "private-ev",
      stream: "static",
      domain: "ev",
      region: {
        keys: ["country:DE"],
        bounds: [5.8, 47.2, 15.1, 55.1],
        basis: "published-region",
        relation: "unknown",
      },
    }),
    baseStream({
      key: "integration:parking-nc:parking:static:nc",
      owner: { kind: "integration", id: "parking-nc" },
      sourceId: "park-a",
      stream: "static",
      domain: "parking",
      region: {
        keys: ["extract:de-bw"],
        bounds: [7.5, 47.5, 10.5, 49.8],
        basis: "published-region",
        relation: "unknown",
      },
    }),
    baseStream({
      key: "integration:parking-nc:parking:static:com",
      owner: { kind: "integration", id: "parking-nc" },
      sourceId: "park-b",
      stream: "static",
      domain: "parking",
      region: {
        keys: ["country:DE"],
        bounds: [5.8, 47.2, 15.1, 55.1],
        basis: "published-region",
        relation: "unknown",
      },
      presence: "empty",
    }),
    baseStream({
      key: "integration:fuel-grey:fuel:catalog:decl",
      owner: { kind: "integration", id: "fuel-grey" },
      sourceId: "fuel-src",
      stream: "catalog",
      domain: "fuel",
      region: { keys: ["extract:no-bounds"], basis: "declared", relation: "unknown" },
    }),
    baseStream({
      key: "integration:cam-disabled:cameras:catalog:unassigned",
      owner: { kind: "integration", id: "cam-disabled" },
      sourceId: "cam-src",
      stream: "catalog",
      domain: "cameras",
      presence: "not-configured",
      publication: { version: null, publishedAt: null, active: false },
      region: { keys: [], basis: "unknown", relation: "unknown", label: "Unassigned cams" },
      freshness: "not-applicable",
      reasons: ["not_configured"],
    }),
    baseStream({
      key: "integration:traffic-live:traffic:catalog:unassigned",
      owner: { kind: "integration", id: "traffic-live" },
      sourceId: "rc-src",
      stream: "catalog",
      domain: "traffic",
      region: { keys: [], basis: "unknown", relation: "unknown", label: "Unassigned traffic" },
    }),
    baseStream({
      key: "integration:geo-world:addresses:catalog:world",
      owner: { kind: "integration", id: "geo-world" },
      sourceId: "geo",
      stream: "catalog",
      domain: "addresses",
      region: { keys: [], bounds: [-179, -85, 179, 85], basis: "declared", relation: "unknown" },
    }),
  ];

  const integrationHealth = {
    updatedAt: FIXED_NOW.getTime() - 15_000,
    results: [
      { id: "router-a:child", name: "child", category: "test", url: "", status: "down" as const },
      { id: "router-a", name: "router-a", category: "test", url: "", status: "up" as const },
      { id: "router-b", name: "router-b", category: "test", url: "", status: "down" as const },
      { id: "charger-a", name: "charger-a", category: "test", url: "", status: "up" as const },
      { id: "charger-b", name: "charger-b", category: "test", url: "", status: "up" as const },
      { id: "parking-nc", name: "parking-nc", category: "test", url: "", status: "up" as const },
      { id: "fuel-grey", name: "fuel-grey", category: "test", url: "", status: "up" as const },
      { id: "geo-world", name: "geo-world", category: "test", url: "", status: "up" as const },
      {
        id: "poi-overture",
        name: "poi-overture",
        category: "test",
        url: "",
        status: "up" as const,
      },
      {
        id: "transit-motis",
        name: "transit-motis",
        category: "test",
        url: "",
        status: "up" as const,
      },
    ],
    checkedAtById: {
      "router-a": FIXED_NOW.getTime() - 15_000,
      "router-b": FIXED_NOW.getTime() - 15_000,
      "charger-a": FIXED_NOW.getTime() - 15_000,
      "charger-b": FIXED_NOW.getTime() - 15_000,
      "parking-nc": FIXED_NOW.getTime() - 15_000,
      "fuel-grey": FIXED_NOW.getTime() - 15_000,
      "geo-world": FIXED_NOW.getTime() - 15_000,
      "poi-overture": FIXED_NOW.getTime() - 15_000,
      "transit-motis": FIXED_NOW.getTime() - 15_000,
    },
    intervalMsById: { "router-a": 60_000 },
  };

  const providerHealth = new Map([
    [
      "ocm",
      {
        providerId: "ocm",
        status: "observed" as const,
        snapshot: {
          state: "degraded" as const,
          successCount: 5,
          failureCount: 1,
          countedFailureCount: 1,
          consecutiveSuccesses: 2,
          consecutiveFailures: 0,
          windowFailureRate: 0.16,
          emaLatencyMs: 250,
          lastSuccessAt: checkedAt,
          lastFailureAt: null,
          lastFailureOutcome: null,
          lastOperatorMessage: "Degraded upstream latency",
          retryAt: null,
          ownsHalfOpenProbe: false,
        },
      },
    ],
  ]);

  const requirementStates = new Map<string, "resolved" | "missing" | "unknown" | "not-required">([
    ["router-a", "resolved"],
    ["router-b", "missing"],
  ]);

  return {
    generatedAt,
    collectionStatus: options.policy === null ? "partial" : "complete",
    authorities: [{ authority: "data-manager", status: "available", observedAt: generatedAt }],
    warnings: options.policy === null ? ["rights_unknown"] : [],
    regions,
    streams,
    catalog: { integrations, providers, rights },
    integrationHealth,
    providerHealth,
    bindings: new Map(),
    requirementStates,
    policy: options.policy,
    unassignedSourceCount: streams.filter(isUnassigned).length,
    dataManagerSnapshotId: "dm-parity-test",
  };
}

describe("CoverageService indexed evaluation parity", () => {
  const policyVariants: Array<{
    name: string;
    policy: CoverageCollection["policy"];
    evConjunction?: boolean;
  }> = [
    { name: "permissive", policy: { allowNonCommercial: true, allowGreyArea: true } },
    { name: "restricted", policy: { allowNonCommercial: false, allowGreyArea: false } },
    { name: "null-policy", policy: null },
    {
      name: "ev-fallback",
      policy: { allowNonCommercial: false, allowGreyArea: true },
      evConjunction: false,
    },
  ];

  for (const variant of policyVariants) {
    it(`matches reference regions() output bit-for-bit (${variant.name})`, async () => {
      const collection = makeFixture({
        policy: variant.policy,
        evConjunction: variant.evConjunction,
      });
      const svc = createCoverageService({
        collector: async () => collection,
        now: () => FIXED_NOW,
      });
      const actual = normalizeJson(await svc.regions({ limit: 50 }));

      const expectedRegions = collection.regions.map((region) => {
        const evaluated = refEvaluateCapabilities(
          collection,
          region,
          "operational",
          FIXED_NOW,
        ).capabilities;
        const domains = Object.fromEntries(
          COVERAGE_DOMAINS.map((domain) => [domain, refDomainSummary(domain, evaluated)]),
        );
        const sourceRows = refSourceRowsFor(collection, region, "operational", FIXED_NOW);
        return {
          region,
          domains,
          sourceCount: sourceRows.length,
          attentionCount: sourceRows.filter(refNeedsAttention).length,
        };
      });

      expect(actual.regions).toEqual(normalizeJson(expectedRegions));
      expect(actual.total).toBe(collection.regions.length);
      expect(actual.unassignedSourceCount).toBe(collection.unassignedSourceCount);
    });

    it(`matches reference report() output bit-for-bit across filters (${variant.name})`, async () => {
      const collection = makeFixture({
        policy: variant.policy,
        evConjunction: variant.evConjunction,
      });
      const svc = createCoverageService({
        collector: async () => collection,
        now: () => FIXED_NOW,
      });

      const queries: CoverageReportQuery[] = [
        { regionId: "extract:de-bw", limit: 100 },
        { regionId: "country:DE", attention: true, limit: 100 },
        { regionId: "country:FJ", limit: 100 },
        { regionId: "extract:no-bounds", assessment: "commercial", limit: 100 },
        { regionId: "extract:invalid-bounds", enabled: true, limit: 100 },
        { regionId: "unassigned", limit: 100 },
        { regionId: "unassigned", enabled: false, attention: true, limit: 100 },
        {
          regionId: "extract:de-bw",
          domain: "ev",
          assessment: "redistribute-source-data",
          limit: 100,
        },
        {
          regionId: "extract:de-bw",
          domain: "parking",
          attention: true,
          assessment: "commercial",
          limit: 100,
        },
      ];

      for (const query of queries) {
        const actual = normalizeJson(await svc.report(query));
        const region = collection.regions.find((r) => r.key === query.regionId);
        expect(region).toBeDefined();
        if (!region) continue;
        const assessment = query.assessment ?? "operational";
        const evaluated = refEvaluateCapabilities(collection, region, assessment, FIXED_NOW);
        const expectedCapabilities = evaluated.capabilities.map(
          ({ operationRights: _rights, ...cap }) => cap,
        );
        const expectedOperations = evaluated.capabilities.map((cap) => ({
          operationId: cap.operationId,
          label: COVERAGE_OPERATION_LABELS[cap.operationId],
          status: cap.status,
          reasons: cap.reasons,
          evidenceKeys: cap.evidenceKeys,
          rights: cap.operationRights,
        }));
        const expectedSources = refSourceRowsFor(collection, region, assessment, FIXED_NOW, query);
        const expectedSummary = COVERAGE_DOMAINS.map((domain) =>
          refDomainSummary(domain, expectedCapabilities),
        );
        const policy = collection.policy;
        const expectedGatedSources = policy
          ? collection.catalog.rights.filter(
              (r) =>
                (r.commercialUse === "no" && !policy.allowNonCommercial) ||
                (r.commercialUse === "unknown" && !policy.allowGreyArea),
            ).length
          : 0;
        const expectedGatedIntegrations = policy
          ? new Set(
              collection.catalog.integrations
                .filter((intg) => {
                  const rs = collection.catalog.rights.filter(
                    (r) => r.owner.kind === "integration" && r.owner.id === intg.id,
                  );
                  return (
                    rs.length > 0 &&
                    rs.every(
                      (r) =>
                        (r.commercialUse === "no" && !policy.allowNonCommercial) ||
                        (r.commercialUse === "unknown" && !policy.allowGreyArea),
                    )
                  );
                })
                .map((i) => i.id),
            ).size
          : 0;

        expect(actual.summary).toEqual(normalizeJson(expectedSummary));
        expect(actual.capabilities).toEqual(normalizeJson(expectedCapabilities));
        expect(actual.operations).toEqual(normalizeJson(expectedOperations));
        expect(actual.sources).toEqual(normalizeJson(expectedSources));
        expect(actual.totalSourceCount).toBe(expectedSources.length);
        expect(actual.policy).toEqual({
          effectiveSourcePolicy: policy
            ? policy.allowNonCommercial && policy.allowGreyArea
              ? "permissive"
              : "restricted"
            : "unknown",
          gatedSourceCount: expectedGatedSources,
          gatedIntegrationCount: expectedGatedIntegrations,
        });
      }
    });
  }

  it("matches reference source() output and 404 semantics for named and unassigned regions", async () => {
    const collection = makeFixture({
      policy: { allowNonCommercial: false, allowGreyArea: false },
    });
    const svc = createCoverageService({
      collector: async () => collection,
      now: () => FIXED_NOW,
    });

    const bwRegion = collection.regions[0];
    const unassignedRegion = collection.regions.find((r) => r.key === "unassigned");
    expect(bwRegion).toBeDefined();
    expect(unassignedRegion).toBeDefined();
    if (!bwRegion || !unassignedRegion) return;

    const namedKey = "integration:charger-a:ev:static:bw";
    const namedActual = normalizeJson(
      await svc.source({ key: namedKey, regionId: bwRegion.key, assessment: "commercial" }),
    );
    const namedStream = collection.streams.find((s) => s.key === namedKey);
    expect(namedStream).toBeDefined();
    if (!namedStream) return;
    const namedFresh = freshenStream(namedStream, FIXED_NOW);
    expect(namedActual.source).toEqual(
      normalizeJson(
        refSourceRow(namedFresh, bwRegion, collection.catalog, "commercial", FIXED_NOW),
      ),
    );
    expect(namedActual.evidence).toEqual(normalizeJson(namedFresh));

    const unassignedKey = "integration:traffic-live:traffic:catalog:unassigned";
    const unassignedActual = normalizeJson(
      await svc.source({ key: unassignedKey, regionId: "unassigned", assessment: "operational" }),
    );
    const unassignedStream = collection.streams.find((s) => s.key === unassignedKey);
    expect(unassignedStream).toBeDefined();
    if (!unassignedStream) return;
    const unassignedFresh = freshenStream(unassignedStream, FIXED_NOW);
    expect(unassignedActual.source).toEqual(
      normalizeJson(
        refSourceRow(
          unassignedFresh,
          unassignedRegion,
          collection.catalog,
          "operational",
          FIXED_NOW,
        ),
      ),
    );

    // Disjoint source (Fiji schedule requested under BW extract) must 404
    await expect(
      svc.source({ key: "service:data-manager:schedule:fiji", regionId: "extract:de-bw" }),
    ).rejects.toMatchObject({ statusCode: 404, code: "SOURCE_NOT_FOUND" });

    // Unassigned source requested under a named region must 404
    await expect(
      svc.source({ key: unassignedKey, regionId: "extract:de-bw" }),
    ).rejects.toBeInstanceOf(CoverageHttpError);
  });

  it("re-evaluates freshness cleanly when clock advances without stale cross-request cache", async () => {
    let currentTime = new Date("2026-09-10T12:00:00.000Z");
    const collection = makeFixture({
      policy: { allowNonCommercial: true, allowGreyArea: true },
    });
    const svc = createCoverageService({
      collector: async () => collection,
      now: () => currentTime,
    });

    const first = await svc.report({ regionId: "extract:de-bw", limit: 100 });
    const firstCharger = first.sources.find((s) => s.key === "integration:charger-a:ev:static:bw");
    expect(firstCharger?.freshness).toBe("current");

    // Advance clock past futureStale (2026-09-11T12:00:00.000Z)
    currentTime = new Date("2026-09-11T13:00:00.000Z");
    const second = await svc.report({ regionId: "extract:de-bw", limit: 100 });
    const secondCharger = second.sources.find(
      (s) => s.key === "integration:charger-a:ev:static:bw",
    );
    expect(secondCharger?.freshness).toBe("stale");
  });
});
