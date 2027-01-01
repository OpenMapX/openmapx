import {
  type BBox,
  closesRoadForCars,
  ROAD_CONDITION_USES,
  type RoadConditionBindingDetail,
  type RoadConditionUse,
} from "@openmapx/core";
import {
  type HostIntegrationContext,
  parseWgs84Point,
  providerHealth,
  scalarQueries,
} from "@openmapx/integration-framework";
import { eventsToFeatureCollection } from "./eventsToGeojson.js";
import { flowSpansForRoutes, parseRouteFlowBody } from "./flowAlongRoute.js";
import { flowToFeatureCollection } from "./flowToGeojson.js";
import {
  collectProviders,
  roadConditionResult,
  roadConditionsPolicy,
  roadFlowResult,
} from "./orchestrator.js";
import { isSeverityLabel, SEVERITY_RANK } from "./severity.js";
import type { RoadConditionEvent } from "./types.js";

/**
 * Lifetime of a cached road-situation response. The client evaluates each
 * effect's state and each situation's expiry at the instant it shows them,
 * so the cache only bounds how late a changed situation can arrive.
 */
const ROAD_EVENT_CACHE_MAX_AGE_S = 60;

function requireAnswer(outcome: string) {
  if (!["ok", "empty", "partial"].includes(outcome))
    throw new Error("Road observations unavailable");
}

async function assertCurrent(ctx: HostIntegrationContext, revision: string) {
  if ((await roadConditionsPolicy(ctx)).revision !== revision)
    throw new Error("Observation policy changed");
}

/**
 * Provider-prefixed situation ids accepted by `/bindings`: `<prefix>:situation:<id>`
 * without path, query or fragment separators (`/`, `\`, `?`, `#`), so an arbitrary
 * query value cannot alter a provider's upstream request path.
 */
const BINDABLE_SITUATION_ID = /^[a-z0-9][a-z0-9-]*:situation:[^/\\?#]+$/;

/**
 * The most situations one `/events` reply carries; the browser's reply ceiling
 * is derived from it. A reply that it shortened, or a provider that stopped
 * before the end of the area, says so with `truncated: true`.
 */
export const MAX_EVENTS_PER_REPLY = 3000;

/**
 * At most `max` situations in their original order: when there are more, those
 * that close the road to cars and then the most severe ones. Whether a road can
 * be driven at all matters to a trip more than any rating.
 */
function mostImportant(events: RoadConditionEvent[], max: number): RoadConditionEvent[] {
  if (events.length <= max) return events;
  const rank = ({ effects, severity }: RoadConditionEvent) =>
    SEVERITY_RANK[severity.label] + (effects.some(closesRoadForCars) ? 100 : 0);
  const kept = new Set([...events].sort((a, b) => rank(b) - rank(a)).slice(0, max));
  return events.filter((event) => kept.has(event));
}

/** The most `/flow-along-route` validation admits: four routes of 20,000 points at full precision. */
const FLOW_ALONG_ROUTE_BODY_LIMIT_BYTES = 4 * 1024 * 1024;

/** What `/bindings` caches for a situation without bindings: a cache keeps no bare null. */
const NO_BINDINGS = { none: true } as const;

/** A comma-separated query list, trimmed, empties dropped, sorted for a stable cache key. */
function listParam(raw: string | undefined): string[] {
  return [
    ...new Set(
      (raw ?? "")
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean),
    ),
  ].sort();
}

/** Road intersections include edges and zero-area boxes, but cannot wrap. */
export function parseBbox(raw: string | undefined): BBox | null {
  if (typeof raw !== "string") return null;
  const parts = raw.split(",");
  if (parts.length !== 4) return null;
  const sw = parseWgs84Point(parts[0], parts[1]);
  const ne = parseWgs84Point(parts[2], parts[3]);
  if (!sw || !ne || sw[0] > ne[0] || sw[1] > ne[1]) return null;
  return [...sw, ...ne];
}

function bboxKey(bbox: BBox): string {
  return bbox.map((n) => n.toFixed(4)).join(",");
}

/**
 * `?horizonDays=7` → "in effect within a week"; `0` → "active now". Anything
 * that isn't a non-negative integer reads as absent (no temporal filter), never
 * as `0`: a typo must not silently hide every upcoming closure.
 */
function parseHorizonDays(raw: string | undefined): number | undefined {
  if (raw == null || raw.trim() === "") return undefined;
  if (!/^\d+$/.test(raw.trim())) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) ? n : undefined;
}

/**
 * What the reader does with the conditions, display unless it says otherwise.
 * Undefined for a use this host does not know: an answer for display would then
 * pass for a permission that nobody gave.
 */
function parseUse(raw: string | undefined): RoadConditionUse | undefined {
  return raw === undefined ? "display" : ROAD_CONDITION_USES.find((use) => use === raw);
}

export function setup(ctx: HostIntegrationContext): void {
  // The layer shows incidents and, beside them, the road's own data sources.
  ctx.registerHealthCheck(async () =>
    providerHealth(
      ctx,
      "road-conditions",
      "message-signs",
      "road-weather",
      "service-vehicles",
      "border-crossings",
    ),
  );

  // GET /events?bbox=west,south,east,north[&use=&kinds=&excludeKinds=&types=&minSeverity=&horizonDays=]
  // Aggregates every enabled road-conditions provider into one GeoJSON
  // FeatureCollection: consumed by both the map overlay and navigation.
  // `kinds` are registry kinds to keep, `excludeKinds` registry kinds to leave
  // out and `types` bare registry type codes, AND-ed as the provider
  // filters them; `minSeverity` is a severity label, and an unknown label
  // reads as no threshold. `use` is what the situations are read for: a source
  // can let them be shown (`display`) and not be warned of (`alerts`).
  ctx.registerRoute("GET", "/events", async (req, reply) => {
    const query = scalarQueries(req.query);
    const bbox = parseBbox(query.bbox);
    if (!bbox) {
      reply.status(400).send({ error: "bbox required: west,south,east,north" });
      return;
    }
    const use = parseUse(query.use);
    if (!use) {
      reply.status(400).send({ error: `use must be one of ${ROAD_CONDITION_USES.join(", ")}` });
      return;
    }

    const kinds = listParam(query.kinds);
    const excludeKinds = listParam(query.excludeKinds);
    const types = listParam(query.types);
    const minSeverity = isSeverityLabel(query.minSeverity) ? query.minSeverity : undefined;
    const horizonDays = parseHorizonDays(query.horizonDays);

    // No configured source is not "no incidents": an empty 200 would let the
    // map legend and navigation's closure baseline read the road as clear.
    // A provider outside this viewport cannot establish a clear road either.
    if (collectProviders(ctx).length === 0) {
      reply.header("Cache-Control", "no-store");
      reply
        .status(503)
        .send({ error: "no road-conditions source is configured", code: "NO_SOURCE" });
      return;
    }

    try {
      const policy = await roadConditionsPolicy(ctx);
      const key = `conditions:query:roads:situations-contributors-v4:${policy.revision}:${use}:${bboxKey(bbox)}:${kinds.join("+")}:${excludeKinds.join("+")}:${types.join("+")}:${minSeverity ?? ""}:${horizonDays ?? ""}`;
      const fc = await ctx.cache.withCache(key, ROAD_EVENT_CACHE_MAX_AGE_S, async () => {
        const result = await roadConditionResult(
          ctx,
          bbox,
          {
            ...(kinds.length > 0 ? { kinds } : {}),
            ...(excludeKinds.length > 0 ? { excludeKinds } : {}),
            ...(types.length > 0 ? { types } : {}),
            ...(minSeverity ? { minSeverity } : {}),
            ...(horizonDays !== undefined ? { horizonDays } : {}),
          },
          policy.excluded,
          use,
        );
        requireAnswer(result.outcome);
        const events = result.items;
        const kept = mostImportant(events, MAX_EVENTS_PER_REPLY);
        const fc = eventsToFeatureCollection(kept);
        return {
          ...fc,
          ...(result.outcome === "partial" ? { partial: true } : {}),
          ...(result.cut || kept.length < events.length ? { truncated: true } : {}),
        };
      });
      await assertCurrent(ctx, policy.revision);
      reply.header("Cache-Control", "no-store");
      reply.send(fc);
    } catch (err) {
      // Never arm the closure baseline from an incomplete negative answer.
      ctx.log.error("road-conditions aggregation failed", err);
      reply.header("Cache-Control", "no-store");
      reply.status(503).send({ error: "road-conditions aggregation failed" });
    }
  });

  // GET /flow?bbox=west,south,east,north
  // Non-tile fallback: aggregates every provider's live speed/congestion
  // segments into one GeoJSON FeatureCollection: the Martin vector tiles
  // (Task 2) are the primary path, this route backs providers/consumers
  // that can't speak MVT.
  ctx.registerRoute("GET", "/flow", async (req, reply) => {
    const bbox = parseBbox(scalarQueries(req.query).bbox);
    if (!bbox) {
      reply.status(400).send({ error: "bbox required: west,south,east,north" });
      return;
    }

    try {
      const policy = await roadConditionsPolicy(ctx);
      const key = `conditions:query:flow:${policy.revision}:${bboxKey(bbox)}`;
      const fc = await ctx.cache.withCache(key, 60, async () => {
        const result = await roadFlowResult(ctx, bbox, undefined, policy.excluded);
        requireAnswer(result.outcome);
        return {
          ...flowToFeatureCollection(result.items),
          ...(result.outcome === "partial" ? { partial: true } : {}),
        };
      });
      await assertCurrent(ctx, policy.revision);
      reply.header("Cache-Control", "no-store");
      reply.send(fc);
    } catch (err) {
      // Unknown traffic is not free-flowing traffic.
      ctx.log.error("road-conditions flow aggregation failed", err);
      reply.header("Cache-Control", "no-store");
      reply.status(503).send({ error: "road-conditions flow aggregation failed" });
    }
  });

  // GET /bindings?provider=<provider id>&id=<situation id>
  // The graph bindings of one situation, with why each stands as it does,
  // asked of the provider that published it. A popup reads it on demand: the
  // situation lists carry no bindings. A situation of a disallowed source, or
  // one its provider no longer serves, answers 404; a provider that cannot
  // answer yet (its source list unread) or fails answers 503, uncached.
  ctx.registerRoute("GET", "/bindings", async (req, reply) => {
    const { provider: providerId, id } = scalarQueries(req.query);
    if (
      !providerId ||
      !id ||
      providerId.length > 128 ||
      id.length > 512 ||
      !BINDABLE_SITUATION_ID.test(id)
    ) {
      reply.status(400).send({ error: "provider and a situation id required" });
      return;
    }
    const provider = collectProviders(ctx).find((p) => p.id === providerId);
    if (!provider?.getBindings) {
      reply.status(404).send({ error: "no bindings for this situation" });
      return;
    }
    try {
      const policy = await roadConditionsPolicy(ctx);
      const disallowed = [...policy.excluded];
      // A situation without bindings is cached as such, so asking for an
      // unknown id again costs no provider read until the entry expires. A
      // provider that cannot answer yet throws, and nothing is cached.
      const cached = await ctx.cache.withCache<RoadConditionBindingDetail | typeof NO_BINDINGS>(
        `conditions:binding:${providerId}:${id}:${policy.revision}`,
        ROAD_EVENT_CACHE_MAX_AGE_S,
        async () =>
          (await provider.getBindings?.(id, { excludedSourceIds: disallowed })) ?? NO_BINDINGS,
      );
      await assertCurrent(ctx, policy.revision);
      const detail = !cached || "none" in cached ? null : cached;
      if (!detail) {
        reply.header("Cache-Control", "no-store");
        reply.status(404).send({ error: "no bindings for this situation" });
        return;
      }
      reply.header("Cache-Control", "no-store");
      reply.send(detail);
    } catch (err) {
      ctx.log.warn("road-conditions binding read failed", err);
      reply.header("Cache-Control", "no-store");
      reply.status(503).send({ error: "road-condition bindings unavailable" });
    }
  });

  // POST /flow-along-route { routes: [{ id, geometry }] }
  // Live speed/congestion matched onto each submitted route polyline and
  // returned as along-route metre spans, so the client can paint the route
  // itself instead of the road segments beside it. POST because a long route's
  // geometry is far past any URL length limit.
  ctx.registerRoute(
    "POST",
    "/flow-along-route",
    async (req, reply) => {
      const routes = parseRouteFlowBody(req.body);
      if (!routes) {
        reply.status(400).send({ error: "routes required: [{ id, geometry: [[lng,lat], …] }]" });
        return;
      }
      try {
        const result = await flowSpansForRoutes(ctx, routes);
        reply.header("Cache-Control", "no-store");
        reply.send(result);
      } catch (err) {
        ctx.log.error("road-conditions route flow failed", err);
        reply.header("Cache-Control", "no-store");
        reply.send({ routes: routes.map((r) => ({ id: r.id, spans: [] })) });
      }
    },
    { bodyLimit: FLOW_ALONG_ROUTE_BODY_LIMIT_BYTES },
  );
}
