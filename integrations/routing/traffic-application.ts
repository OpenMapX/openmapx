import {
  closesRoadForCars,
  getRoadConditionRoutingDecision,
  type RoadConditionEffect,
  type RoadConditionEvent,
  type RoadConditionRightsPolicy,
  type RoadConditionRouteImpact,
  type Route,
  type RoutingTrafficProof,
  speedCapKph,
  type TrafficApplicationReceipt,
  type TrafficApplicationSnapshot,
} from "@openmapx/core";
import { dataManagerOperations } from "@openmapx/core/data-manager-contracts";
import {
  getGetAppliedTrafficConditionsUrl,
  validateDataManagerBaseUrl,
} from "@openmapx/core/data-manager-sdk";
import { envString } from "@openmapx/core/server-env";
import { readDataManagerToken } from "@openmapx/core/service-secret-files";
import {
  collectOrderedProviders,
  type HostIntegrationContext,
  type RoadConditionsProvider,
} from "@openmapx/integration-framework";
import { assessRoadConditionForRoute } from "./road-condition-routing.js";

/**
 * What the live-traffic writer does to an edge for an effect: close it, cap
 * its speed, or nothing. A closure wins over a cap, as on the writer's side.
 */
export function engineEffectOf(
  effect: RoadConditionEffect,
): TrafficApplicationReceipt["effect"] | null {
  if (closesRoadForCars(effect)) return "closure";
  return speedCapKph(effect) !== undefined ? "speed_cap" : null;
}

/**
 * The operator's data-use policy for routing, from an authoritative policy
 * snapshot; a snapshot that does not state a flag grants nothing by it.
 */
export function rightsPolicyOf(
  policy: { allowGreyArea?: boolean; allowNonCommercial?: boolean } | undefined,
): RoadConditionRightsPolicy {
  return {
    allowGreyArea: policy?.allowGreyArea === true,
    allowNonCommercial: policy?.allowNonCommercial === true,
  };
}

/** A receipt names one effect of one situation: `<situationId>#<effectId>`, as the wire does. */
export function receiptObservationId(
  event: Pick<RoadConditionEvent, "id">,
  effect: { id: string },
) {
  return `${event.id}#${effect.id}`;
}

export function receiptCoversEffect(
  event: RoadConditionEvent,
  effect: RoadConditionEffect,
  snapshot: TrafficApplicationSnapshot,
  proof: RoutingTrafficProof,
  disallowed: ReadonlySet<string>,
  now: number,
  rightsPolicy?: RoadConditionRightsPolicy,
): boolean {
  const e = event.routingEvidence?.[effect.id];
  const applied = engineEffectOf(effect);
  if (
    !e ||
    !applied ||
    !getRoadConditionRoutingDecision(event, effect, {
      evaluatedAt: now,
      travelAt: now,
      disallowedSources: disallowed,
      sharedTraffic: true,
      ...(rightsPolicy ? { rightsPolicy } : {}),
    }).eligible
  )
    return false;
  const observationId = receiptObservationId(event, effect);
  return snapshot.receipts.some(
    (r) =>
      r &&
      r.observationId === observationId &&
      r.observationRevision === String(e.record_revision) &&
      r.sourceId === event.source &&
      r.sourceGraphGeneration === e.graph_generation &&
      r.graphGeneration === proof.graphGeneration &&
      r.policyRevision === snapshot.policyRevision &&
      r.complete === true &&
      r.effect === applied &&
      Date.parse(r.validUntil) > now &&
      Array.isArray(r.edgeKeys) &&
      r.edgeKeys.length > 0 &&
      JSON.stringify(r.intendedSpans) === JSON.stringify(e.segments) &&
      r.sourceLicense === e.source_license &&
      r.attribution === e.attribution,
  );
}

export function snapshotMatchesProof(
  snapshot: TrafficApplicationSnapshot | null,
  proof: RoutingTrafficProof,
  now: number,
): snapshot is TrafficApplicationSnapshot {
  return Boolean(
    snapshot &&
      proof.schemaVersion === 1 &&
      (proof.costing === "auto" || proof.costing === "motorcycle") &&
      (proof.endpoint === "route" || proof.endpoint === "optimized_route") &&
      typeof proof.requestId === "string" &&
      proof.requestId.length > 0 &&
      snapshot.schemaVersion === 1 &&
      snapshot.mode === "active" &&
      typeof snapshot.providerId === "string" &&
      snapshot.providerId.length > 0 &&
      snapshot.writeId &&
      snapshot.writeId === proof.writeId &&
      snapshot.engineBootId &&
      snapshot.engineBootId === proof.engineBootId &&
      snapshot.graphGeneration === proof.graphGeneration &&
      snapshot.policyRevision &&
      Array.isArray(snapshot.receipts) &&
      snapshot.receipts.length <= 100_000 &&
      snapshot.receipts.every(
        (r) =>
          r && typeof r === "object" && Array.isArray(r.edgeKeys) && Array.isArray(r.intendedSpans),
      ) &&
      Date.parse(snapshot.validUntil ?? "") > now &&
      Date.parse(proof.validUntil) > now &&
      Date.parse(snapshot.writtenAt ?? "") <= Date.parse(proof.evaluatedAt) &&
      Date.parse(proof.evaluatedAt) <= now,
  );
}

async function readSnapshot(
  ctx: HostIntegrationContext,
): Promise<TrafficApplicationSnapshot | null> {
  try {
    const token = readDataManagerToken();
    if (!token) return null;
    const base = validateDataManagerBaseUrl(
      ctx.getRequiredService("data-manager")?.url ??
        envString("DATA_MANAGER_URL", "http://localhost:4000"),
    );
    const response = await ctx.http.get<unknown>(`${base}${getGetAppliedTrafficConditionsUrl()}`, {
      timeoutMs: 2_000,
      maxResponseBytes: 8 * 1024 * 1024,
      cache: { ttl: 0 },
      headers: { Authorization: `Bearer ${token}`, "Cache-Control": "no-cache" },
    });
    return dataManagerOperations.getAppliedTrafficConditions.responses[200].schema.parse(response);
  } catch {
    return null;
  }
}

/**
 * Reconcile the actual returned routes with fresh writer and source evidence.
 * `providerId` is the routing integration that served them; the writer's
 * snapshot vouches only for the engine it names.
 */
async function reconcileRouteTraffic(
  ctx: HostIntegrationContext,
  routes: Route[],
  fallback: RoadConditionRouteImpact | undefined,
  providerId: string | undefined,
): Promise<RoadConditionRouteImpact | undefined> {
  if (
    !providerId ||
    !fallback ||
    !routes.length ||
    routes.some((r) => !r.trafficProof || (r.mode !== "driving" && r.mode !== "motorcycle"))
  )
    return fallback;
  const proofs = routes.map((r) => r.trafficProof as RoutingTrafficProof);
  const snapshot = await readSnapshot(ctx);
  let now = Date.now();
  if (
    !snapshot ||
    snapshot.providerId !== providerId ||
    proofs.some((p) => !snapshotMatchesProof(snapshot, p, now))
  )
    return fallback;
  const coords = routes.flatMap((r) => r.geometry);
  if (!coords.length) return fallback;
  const bbox: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [lon, lat] of coords) {
    bbox[0] = Math.min(bbox[0], lon - 0.05);
    bbox[1] = Math.min(bbox[1], lat - 0.05);
    bbox[2] = Math.max(bbox[2], lon + 0.05);
    bbox[3] = Math.max(bbox[3], lat + 0.05);
  }
  // In the operator's order, the order the road-conditions merge uses.
  const providers = collectOrderedProviders<RoadConditionsProvider>(ctx, "road-conditions").map(
    ({ provider }) => provider,
  );
  if (!providers.length) return fallback;
  const settled = await Promise.allSettled(
    providers.map(async (p) => {
      if (!p.getRoutingEvents) throw new Error("Complete routing observations unavailable");
      const result = await p.getRoutingEvents(bbox);
      if (
        result?.complete !== true ||
        !Array.isArray(result.events) ||
        result.events.length > 100_000
      )
        throw new Error("Incomplete routing observations");
      return result.events;
    }),
  );
  const policy = await ctx.getRoadConditionsPolicySnapshot?.();
  if (
    !policy?.authoritative ||
    policy.revision !== snapshot.policyRevision ||
    !(Date.parse(policy.validUntil ?? "") > Date.now())
  )
    return fallback;
  const disallowed = new Set(
    policy.disallowedDataSourceIds ?? [
      ...policy.disallowedSourceIds,
      ...((await ctx.getDisallowedSourceIds?.()) ?? []),
    ],
  );
  const rightsPolicy = rightsPolicyOf(policy);
  if (
    snapshot.receipts.some(
      (r) => disallowed.has(r.sourceId) || r.policyRevision !== policy.revision,
    )
  )
    return fallback;
  now = Date.now();
  if (proofs.some((p) => !snapshotMatchesProof(snapshot, p, now))) return fallback;
  // Complete queries may contain far more events than the display list.
  const receiptsById = new Map<string, TrafficApplicationSnapshot["receipts"]>();
  for (const receipt of snapshot.receipts) {
    const entries = receiptsById.get(receipt.observationId) ?? [];
    entries.push(receipt);
    receiptsById.set(receipt.observationId, entries);
  }
  const reasons = new Set<string>();
  const deadlines = [
    Date.parse(policy.validUntil as string),
    Date.parse(snapshot.validUntil as string),
    ...proofs.map((p) => Date.parse(p.validUntil)),
  ];
  for (const result of settled) {
    if (result.status === "rejected") {
      reasons.add("road_condition_provider_unavailable");
      continue;
    }
    for (const event of result.value) {
      if (disallowed.has(event.source)) continue;
      for (const effect of event.effects ?? []) {
        const e = event.routingEvidence?.[effect.id];
        if (
          e &&
          (disallowed.has(e.source_id) || (e.child_source_id && disallowed.has(e.child_source_id)))
        )
          continue;
        const applied = engineEffectOf(effect);
        // Effects the provider did not bind and the writer could never apply
        // (advisories, delays, a detour) leave the route's proof untouched.
        if (!e) {
          if (applied) reasons.add("missing_routing_evidence");
          continue;
        }
        const decision = getRoadConditionRoutingDecision(event, effect, {
          evaluatedAt: now,
          travelAt: now,
          disallowedSources: disallowed,
          sharedTraffic: true,
          rightsPolicy,
        });
        if (!decision.eligible) {
          for (const reason of decision.reasons) reasons.add(reason);
          continue;
        }
        if (!applied) continue;
        if (decision.validUntil) deadlines.push(Date.parse(decision.validUntil));
        const effectReceipts = receiptsById.get(receiptObservationId(event, effect)) ?? [];
        const effectSnapshot = { ...snapshot, receipts: effectReceipts };
        const covered = proofs.every((p) =>
          receiptCoversEffect(event, effect, effectSnapshot, p, disallowed, now, rightsPolicy),
        );
        if (!covered) reasons.add("incomplete_engine_application");
        for (const route of routes) {
          const assessment = assessRoadConditionForRoute(event, effect, {
            evaluatedAt: now,
            travelAt: now,
            mode: route.mode,
            sharedTrafficApplied: covered,
            disallowedSources: disallowed,
            rightsPolicy,
          });
          for (const reason of assessment.reasons) reasons.add(reason);
        }
        if (covered) {
          for (const r of effectReceipts) deadlines.push(Date.parse(r.validUntil));
        }
      }
    }
  }
  const validUntil = deadlines.reduce(
    (earliest, deadline) => Math.min(earliest, deadline),
    Infinity,
  );
  if (!(validUntil > Date.now())) reasons.add("expired_engine_application");
  return {
    availability: reasons.size ? "limited" : "current",
    evaluatedAt: new Date(now).toISOString(),
    validUntil: Number.isFinite(validUntil) ? new Date(validUntil).toISOString() : null,
    reasons: [...reasons],
  };
}

export async function verifyRouteTraffic(
  ctx: HostIntegrationContext,
  routes: Route[],
  fallback: RoadConditionRouteImpact | undefined,
  providerId: string | undefined,
): Promise<RoadConditionRouteImpact | undefined> {
  try {
    return await reconcileRouteTraffic(ctx, routes, fallback, providerId);
  } catch {
    return fallback;
  }
}
