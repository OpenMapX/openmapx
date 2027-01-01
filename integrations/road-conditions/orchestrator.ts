import type { BBox } from "@openmapx/core";
import {
  captureIntegrationContributorCatalogue,
  collectOrderedProviders,
  type HostIntegrationContext,
  parseContributors,
  resolveCapturedContributors,
  roadConditionsFor,
  snapshotContributors,
} from "@openmapx/integration-framework";
import { recordedRoadConditionAttributions } from "./attributions.js";
import { dedupeRoadConditionEvents } from "./dedupe.js";
import { SEVERITY_RANK } from "./severity.js";
import type {
  RoadConditionEvent,
  RoadConditionsProvider,
  RoadConditionsQuery,
  RoadConditionUse,
  RoadFlowQuery,
  RoadFlowSegment,
} from "./types.js";

/** A flow segment stamped with the producing integration id, mirroring
 * `RoadConditionEvent.provider`, not part of the `RoadFlowSegment` contract
 * type itself (segments have no such field), so it is added here at the
 * aggregation boundary rather than on the wire type. */
export type RoadFlowSegmentWithProvider = RoadFlowSegment & { provider: string };

/** A provider that implements the optional `getFlow` capability. */
type FlowCapableProvider = RoadConditionsProvider & {
  getFlow: NonNullable<RoadConditionsProvider["getFlow"]>;
};

/**
 * All road-conditions providers registered across enabled integrations, in
 * the operator's order (unlisted ones in registration order). Merges iterate
 * in this order, so of two equally fresh copies of a situation the earlier
 * provider's survives.
 */
export function collectProviders(ctx: HostIntegrationContext): RoadConditionsProvider[] {
  return collectOrderedProviders<RoadConditionsProvider>(ctx, "road-conditions").map(
    ({ provider }) => provider,
  );
}

function coversBbox(coverage: RoadConditionsProvider["coverage"], bbox: BBox): boolean {
  if (!coverage || "all" in coverage) return true;
  const [w, s, e, n] = bbox;
  const [cw, cs, ce, cn] = coverage.bbox;
  return !(e < cw || w > ce || n < cs || s > cn);
}

/**
 * Whether a situation starts within `horizonDays` days from `now`. One with no
 * parseable start has no announced beginning, so it counts as already in
 * effect and is never filtered out: the same rule the provider's record
 * read applies to a situation without a validity start.
 */
function withinHorizon(e: RoadConditionEvent, horizonDays: number, now: number): boolean {
  if (!e.validity.start) return true;
  const from = Date.parse(e.validity.start);
  if (Number.isNaN(from)) return true;
  return from <= now + horizonDays * 86_400_000;
}

/** Every source a situation names: its own, and each effect's routing evidence's. */
function sourceIds(e: RoadConditionEvent): string[] {
  return [
    e.source,
    ...Object.values(e.routingEvidence ?? {}).flatMap((evidence) => [
      evidence.source_id,
      ...(evidence.child_source_id ? [evidence.child_source_id] : []),
    ]),
  ];
}

/**
 * An answer no provider gave is not an empty one: when every asked provider
 * failed, the aggregate fails too, so the caller answers unavailable and caches
 * nothing. An empty 200 would read as a clear road, and navigation arms its
 * closure baseline from it. Some providers failing still answers with the rest.
 */
function rejectWhenEveryProviderFailed(
  settled: readonly PromiseSettledResult<unknown>[],
  what: string,
): void {
  const failures = settled.filter(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (settled.length > 0 && failures.length === settled.length) {
    throw new AggregateError(
      failures.map((failure) => failure.reason),
      `every ${what} provider failed`,
    );
  }
}

/**
 * Fans the query out to every enabled provider in parallel, tolerating
 * individual failures (`Promise.allSettled`), stamps each event with the
 * producing integration id, drops events whose `source` the operator's data-use
 * policy disallows, then dedupes across providers. This is a MERGE (the union of
 * all providers' events), not a fallback chain.
 */
export async function aggregateRoadConditions(
  ctx: HostIntegrationContext,
  bbox: BBox,
  opts?: RoadConditionsQuery,
  excluded?: ReadonlySet<string>,
) {
  return (await roadConditionResult(ctx, bbox, opts, excluded)).items;
}

function result<T>(
  items: T[],
  asked: number,
  failed: boolean,
  filtered: boolean,
  contributors: readonly unknown[],
  /** A provider answered, and said that it knows of more than it could give. */
  gap = false,
) {
  const outcome = !asked
    ? "outside-coverage"
    : items.length
      ? failed || filtered || gap
        ? "partial"
        : "ok"
      : failed
        ? "unavailable"
        : gap
          ? "partial"
          : filtered
            ? "policy"
            : "empty";
  return { items, outcome, contributors } as const;
}

export async function roadConditionResult(
  ctx: HostIntegrationContext,
  bbox: BBox,
  opts?: RoadConditionsQuery,
  excluded?: ReadonlySet<string>,
  use: RoadConditionUse = "display",
) {
  const acquisitions = collectOrderedProviders<RoadConditionsProvider>(
    ctx,
    "road-conditions",
  ).filter(({ provider }) => coversBbox(provider.coverage, bbox));
  const providers = acquisitions.map(({ provider }) => provider);
  const disallowed = new Set([
    ...(excluded ?? (await roadConditionsPolicy(ctx)).excluded),
    ...(opts?.excludedSourceIds ?? []),
  ]);
  const providerOptions = disallowed.size ? { ...opts, excludedSourceIds: [...disallowed] } : opts;
  const settled = await Promise.allSettled(
    acquisitions.map(async ({ provider: p, integrationId }) => {
      const catalogue = captureIntegrationContributorCatalogue(ctx, "road-conditions");
      const { events, partial } = await roadConditionsFor(p, use, bbox, providerOptions);
      const credited = events.map((event) => {
        const native = parseContributors(event.contributors);
        if (native !== undefined) return { ...event, contributors: native };
        const sourceId = event.attribution.sourceId ?? event.source;
        const resolved = resolveCapturedContributors(catalogue, integrationId, {
          sourceIds: [sourceId],
        });
        const contributors = resolved.length
          ? snapshotContributors(
              resolved,
              event.attribution.notice ? [{ sourceId, name: event.attribution.notice }] : [],
            )
          : recordedRoadConditionAttributions(event);
        return { ...event, contributors };
      });
      return { events: credited, partial };
    }),
  );

  const merged: RoadConditionEvent[] = [];
  for (const [i, { id: providerId }] of providers.entries()) {
    const res = settled[i];
    if (res?.status === "fulfilled") {
      for (const e of res.value.events) merged.push({ ...e, provider: e.provider || providerId });
    } else {
      ctx.log.warn(`[road-conditions] provider ${providerId} failed`, res?.reason);
    }
  }
  rejectWhenEveryProviderFailed(settled, "road conditions");

  const allowed =
    disallowed.size > 0
      ? merged.filter((e) => !sourceIds(e).some((id) => disallowed.has(id)))
      : merged;

  // Providers that can push the filters into their own query already have;
  // applying them again here is what guarantees
  // the semantics for third-party providers that ignore `opts` entirely.
  const now = Date.now();
  const items = dedupeRoadConditionEvents(allowed).filter(
    (e) =>
      matchesClassification(e, opts) &&
      (opts?.minSeverity == null ||
        SEVERITY_RANK[e.severity.label] >= SEVERITY_RANK[opts.minSeverity]) &&
      (opts?.horizonDays == null || withinHorizon(e, opts.horizonDays, now)),
  );
  const stopped = (reason: string) =>
    settled.some((r) => r.status === "fulfilled" && r.value.partial === reason);
  return {
    ...result(
      items,
      providers.length,
      settled.some((r) => r.status === "rejected"),
      allowed.length < merged.length,
      items.flatMap((e) => e.contributors ?? []),
      stopped("unavailable"),
    ),
    /** A provider stopped before the end of the area; a smaller one shows the rest. */
    cut: stopped("area"),
  };
}

/**
 * Whether a situation is of a requested kind, of no excluded kind and of a
 * requested type (a bare type code), as the provider filters `/situations`.
 * An absent or empty list does not narrow.
 */
function matchesClassification(e: RoadConditionEvent, opts?: RoadConditionsQuery): boolean {
  const kinds = opts?.kinds ?? [];
  const types = opts?.types ?? [];
  return (
    (kinds.length === 0 || kinds.includes(e.kind)) &&
    !opts?.excludeKinds?.includes(e.kind) &&
    (types.length === 0 || types.includes(e.type))
  );
}

/** Bind each cache entry and the data used to build it to the same policy. */
export async function roadConditionsPolicy(ctx: HostIntegrationContext) {
  const snapshot = await ctx.getRoadConditionsPolicySnapshot?.();
  if (snapshot)
    return {
      revision: snapshot.revision + (snapshot.displayRevision ?? ""),
      excluded: new Set(snapshot.disallowedDataSourceIds ?? snapshot.disallowedSourceIds),
    };
  const excluded = (await ctx.getDisallowedSourceIds?.()) ?? new Set<string>();
  return { revision: JSON.stringify([...excluded].sort()), excluded };
}

/**
 * Fans the flow query out to every enabled provider that implements the
 * optional `getFlow` capability, tolerating individual failures
 * (`Promise.allSettled`), and stamps each segment with the producing
 * integration id. Unlike {@link aggregateRoadConditions} this is a plain
 * merge with no dedup step: segments are already unique by `segment_id`
 * (the producing provider owns that uniqueness), so there is nothing to
 * collapse across providers.
 */
export async function aggregateRoadFlow(
  ctx: HostIntegrationContext,
  bbox: BBox,
  opts: RoadFlowQuery | undefined,
  disallowed: ReadonlySet<string>,
) {
  return (await roadFlowResult(ctx, bbox, opts, disallowed)).items;
}
export async function roadFlowResult(
  ctx: HostIntegrationContext,
  bbox: BBox,
  opts: RoadFlowQuery | undefined,
  disallowed: ReadonlySet<string>,
) {
  const providers = collectProviders(ctx).filter(
    (p): p is FlowCapableProvider =>
      coversBbox(p.coverage, bbox) && typeof p.getFlow === "function",
  );
  const settled = await Promise.allSettled(providers.map((p) => p.getFlow(bbox, opts)));

  const merged: RoadFlowSegmentWithProvider[] = [];
  for (const [i, { id: providerId }] of providers.entries()) {
    const res = settled[i];
    if (res?.status === "fulfilled") {
      for (const s of res.value) merged.push({ ...s, provider: providerId });
    } else {
      ctx.log.warn(`[road-conditions] provider ${providerId} failed getFlow`, res?.reason);
    }
  }
  rejectWhenEveryProviderFailed(settled, "road flow");

  const items =
    disallowed.size > 0
      ? merged.filter(
          (s) =>
            (!s.source || !disallowed.has(s.source)) &&
            !Object.values(s.fieldContributors ?? {}).some((credits) =>
              credits.some(({ sourceId }) => disallowed.has(sourceId)),
            ),
        )
      : merged;
  return result(
    items,
    providers.length,
    settled.some((r) => r.status === "rejected"),
    items.length < merged.length,
    items.flatMap((item) => Object.values(item.fieldContributors ?? {}).flat()),
  );
}
