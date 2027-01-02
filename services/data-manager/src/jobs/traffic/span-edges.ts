import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { isRoutingRelevantBinding, readBoundedResponseText } from "@openmapx/core";
import { atomicWriteFile } from "../../utils/atomic-write.js";
import {
  type BoundCondition,
  type BoundSpan,
  conditionCanRoute,
  spanKey,
} from "./conditions-to-edges.js";
import { parseSpeedCsv } from "./speed-rows.js";
import { decodeGraphId, type WayEdge } from "./ways-to-edges.js";

export interface SpanEdgesDeps {
  /** Base URL of the routing container, e.g. `http://openmapx-valhalla:8002`. */
  valhallaUrl: string;
  waysToEdges: Map<number, WayEdge[]>;
  /** Test seam; production callers use the global `fetch`. */
  fetch?: typeof fetch;
  timeoutMs?: number;
  concurrency?: number;
  /**
   * Wall-clock ceiling for one resolve pass. Tracing runs inline in the
   * live-traffic cycle, so an unreachable routing container must not be able
   * to stretch that cycle past its own cadence.
   */
  budgetMs?: number;
  logger?: { warn: (m: string, extra?: Record<string, unknown>) => void };
}

/** Fractions on this directed Valhalla edge, never fractions on the OSM way.
 * Only speed traces carry a portion. They have their own in-memory cache. */
export interface TracedEdge extends WayEdge {
  portion?: { from: number; to: number };
}

/** `spanKey` → accepted edges; `null` = trace cannot prove the complete span. */
export type SpanEdgeCache = Map<string, TracedEdge[] | null>;

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_CONCURRENCY = 4;
/**
 * Half the live-traffic cycle's 2-minute cadence, minus room for the fetch and
 * the write it shares that cycle with. Deliberately a constant and not an
 * operator knob: it protects an invariant (the live-speed write happens every
 * cycle), and untraced partial spans remain unapplied.
 */
export const SPAN_TRACE_BUDGET_MS = 30_000;

const TRACE_FILTER = [
  "edge.id",
  "edge.way_id",
  "edge.length",
  "matched.type",
  "matched.edge_index",
];

const SPEED_FILTER = [
  ...TRACE_FILTER,
  "matched.distance_along_edge",
  "matched.distance_from_trace_point",
  "matched.begin_route_discontinuity",
  "matched.end_route_discontinuity",
];
interface TraceResponse {
  edges?: Array<{
    id?: number | string;
    way_id?: number;
    source_percent_along?: number;
    target_percent_along?: number;
  }>;
  matched_points?: Array<{
    type?: string;
    edge_index?: number;
    distance_along_edge?: number;
    distance_from_trace_point?: number;
    begin_route_discontinuity?: boolean;
    end_route_discontinuity?: boolean;
  }>;
}

function consistentBound(bound: number | undefined, point: number, endpoint: boolean): boolean {
  if (bound === undefined) return true;
  return (
    typeof bound === "number" &&
    bound >= 0 &&
    bound <= 1 &&
    (endpoint && point > 0 && point < 1 ? Math.abs(bound - point) <= 0.001001 : bound === point)
  );
}

export interface ResolveSpanEdgesResult {
  resolved: Map<string, TracedEdge[]>;
  /** Spans a trace was dispatched for this pass. */
  traced: number;
  /**
   * Traced spans whose answer could not be obtained (transport failure). NOT
   * cached, so they are retried next cycle. A rising count means the routing
   * container is unhealthy, not that the spans are unmatchable.
   */
  unanswered: number;
  /** Traced spans Valhalla answered with nothing acceptable. Cached. */
  negative: number;
  /** Spans left untraced because the pass ran out of its time budget. Not cached. */
  skippedBudget: number;
  cacheHits: number;
}

// Valhalla 3.9.3 trace_attributes_action.cc reports a failed map_snap
// as HTTP 400 with this code. Never infer it from status or prose alone.
const MAP_MATCH_FAILED = 444;

async function traceErrorCode(response: Response): Promise<number | undefined> {
  try {
    const problem = JSON.parse(await readBoundedResponseText(response, 4096)) as {
      error_code?: unknown;
    } | null;
    const code = problem?.error_code;
    if (typeof code === "number" && Number.isSafeInteger(code)) return code;
  } catch {
    // An unreadable or oversized error body gives no verdict on the span.
  }
  return undefined;
}

/**
 * Asks Valhalla which edges the complete span geometry covers. Every returned
 * edge must match the bound way and direction; accepting a subset would hide
 * incomplete coverage. Partial spans without a complete result remain unapplied.
 *
 * `null` is a verdict about the span (traced, nothing acceptable) and is
 * safe to cache. `undefined` means the question went unanswered (the routing
 * container was unreachable, slow, or returned something unusable), so the
 * span must be retried rather than remembered as untraceable.
 */
export async function traceSpanEdges(
  span: BoundSpan,
  deps: SpanEdgesDeps,
  kind: "condition" | "speed" | "profile" = "condition",
): Promise<TracedEdge[] | null | undefined> {
  if (!span.geometry || span.geometry.length < 2) return null;
  const wayEdges = deps.waysToEdges.get(span.wayId);
  // Nothing to cross-check against, so nothing could be accepted anyway. Do
  // not spend a routing request to learn that.
  if (!wayEdges || wayEdges.length === 0) return null;

  const needsPortions = kind !== "condition";
  const doFetch = deps.fetch ?? fetch;
  const body = {
    shape: span.geometry.map(([lon, lat]) => ({ lat, lon })),
    costing: "auto",
    // Match to the street graph independently of the traffic being replaced.
    costing_options: { auto: { speed_types: [] } },
    shape_match: "map_snap",
    trace_options: { search_radius: 30, gps_accuracy: 5 },
    filters: { attributes: needsPortions ? SPEED_FILTER : TRACE_FILTER, action: "include" },
  };
  const url = `${deps.valhallaUrl.replace(/\/+$/, "")}/trace_attributes`;

  let data: TraceResponse;
  try {
    const res = await doFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    if (!res.ok) {
      // A weekly bake discards its cache at the end of the pass. Live
      // caches persist across cycles and must retry even HTTP 400s, which
      // can also occur while the engine is still loading its tiles.
      if (kind === "profile") {
        const code = await traceErrorCode(res);
        if (res.status === 400 && code === MAP_MATCH_FAILED) return null;
        deps.logger?.warn("span-edges: trace HTTP error", {
          wayId: span.wayId,
          status: res.status,
          code,
        });
      } else {
        await res.body?.cancel();
      }
      return undefined;
    }
    data = (await res.json()) as TraceResponse;
    if (
      kind === "profile" &&
      (!Array.isArray(data?.matched_points) || !Array.isArray(data?.edges))
    ) {
      deps.logger?.warn("span-edges: incomplete trace response", {
        wayId: span.wayId,
        status: res.status,
      });
      return undefined;
    }
  } catch (err) {
    deps.logger?.warn("span-edges: trace request failed", {
      wayId: span.wayId,
      err: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }

  const points = data.matched_points ?? [];
  // Every supplied geometry point must match; a partial trace is not proof.
  if (
    points.length !== span.geometry.length ||
    points.some((p) => p.type !== "matched" && p.type !== "interpolated")
  )
    return null;

  // Only a continuous, ordered match proves the measured portion of each edge.
  const edges = data.edges ?? [];
  if (needsPortions) {
    let prior = -1,
      previousAlong = 0;
    for (const point of points) {
      const index = point.edge_index,
        along = point.distance_along_edge,
        distance = point.distance_from_trace_point;
      if (
        index === undefined ||
        !Number.isInteger(index) ||
        index < 0 ||
        index >= edges.length ||
        index < prior ||
        typeof along !== "number" ||
        !(along >= 0 && along <= 1) ||
        (index === prior && along < previousAlong) ||
        typeof distance !== "number" ||
        !(distance >= 0 && distance <= 5) ||
        point.begin_route_discontinuity ||
        point.end_route_discontinuity
      )
        return null;
      prior = index;
      previousAlong = along;
    }
    if (points[0]?.edge_index !== 0 || prior !== edges.length - 1) return null;
  }
  const forward = span.dir === "f";
  const accepted: TracedEdge[] = [];
  const seen = new Set<string>();
  for (const [index, edge] of edges.entries()) {
    if (edge.id == null || Number(edge.way_id) !== span.wayId) return null;
    let decoded: { level: number; tile: number; index: number };
    try {
      if (
        typeof edge.id !== "number" &&
        (typeof edge.id !== "string" || !/^\d{1,14}$/.test(edge.id))
      )
        return null;
      const raw = BigInt(edge.id);
      if (raw < 0n || raw >= 1n << 46n) return null;
      decoded = decodeGraphId(raw);
    } catch {
      return null;
    }
    const match = wayEdges.find(
      (candidate) =>
        candidate.level === decoded.level &&
        candidate.tile === decoded.tile &&
        candidate.index === decoded.index &&
        candidate.forward === forward,
    );
    if (!match) return null;
    const key = `${decoded.level}:${decoded.tile}:${decoded.index}`;
    if (seen.has(key)) {
      if (needsPortions) return null;
      continue;
    }
    seen.add(key);
    if (needsPortions) {
      const from = index === 0 ? points[0]?.distance_along_edge : 0;
      const to = index === edges.length - 1 ? points.at(-1)?.distance_along_edge : 1;
      // Valhalla serializes edge bounds to three decimals, matched points
      // to six. Use the latter. An interior cut would leave an unproven gap.
      if (
        from === undefined ||
        to === undefined ||
        !consistentBound(edge.source_percent_along, from, index === 0) ||
        !consistentBound(edge.target_percent_along, to, index === edges.length - 1)
      )
        return null;
      if (from === to) continue; // An endpoint can sit exactly at a junction.
      if (from !== 0 || to !== 1) {
        accepted.push({ ...match, portion: { from, to } });
        continue;
      }
    }
    accepted.push(match);
  }
  return accepted.length > 0 ? accepted : null;
}

/**
 * Resolves every routing-relevant span, tracing only cache misses with bounded
 * concurrency and a wall-clock budget. A traced-but-unmatched span is cached as
 * `null` (`negative`) so it is not re-traced on every cycle;
 * `saveSpanEdgeCache` drops the entry once the span stops being referenced. A
 * transport failure (`unanswered`) and a span dropped for want of budget
 * (`skippedBudget`) are NOT cached, so both are retried on the next cycle
 * instead of being pinned to a negative result by one bad minute. Never
 * throws: unresolved partial spans have no entry in `resolved` and remain
 * unapplied; only proven whole-way spans can use the caller’s whole-way map.
 */
export async function resolveSpanEdges(
  conditions: BoundCondition[],
  cache: SpanEdgeCache,
  deps: SpanEdgesDeps,
  trace: typeof traceSpanEdges = traceSpanEdges,
): Promise<ResolveSpanEdgesResult> {
  const spans = new Map<string, BoundSpan>();
  for (const condition of conditions) {
    // Mirrors the consumer's skip rules so no request is spent on a span whose
    // condition never reaches the override map.
    if (!isRoutingRelevantBinding(condition.bindingStatus)) continue;
    if (!conditionCanRoute(condition)) continue;
    for (const span of condition.segments) {
      const key = spanKey(
        condition.cacheGeneration ? `${condition.cacheGeneration}:${condition.id}` : condition.id,
        span,
      );
      spans.set(key, span);
    }
  }
  return resolveTraces(spans, cache, deps, trace);
}

/** A separate, graph-scoped cache: incident matches omit endpoint
 * fractions and must never serve as proof for live speeds. */
export async function resolveSpeedEdges(
  csv: string,
  cache: SpanEdgeCache,
  deps: SpanEdgesDeps & { visitWay?: (id: number) => void; previousMap?: Map<number, WayEdge[]> },
  trace: typeof traceSpanEdges = traceSpanEdges,
) {
  const spans = new Map<string, BoundSpan>();
  // Check whole ways too when a refresh is due. Reuse the bounded
  // partial-row pass instead of allocating a second copy of the snapshot.
  if (deps.visitWay || (csv.includes(" ") && csv.includes(";")))
    for (const row of parseSpeedCsv(csv, true, deps.visitWay).rows) {
      if (row.partial && deps.waysToEdges.has(row.wayId))
        spans.set(row.partial.key, row.partial.span);
    }
  // Within an engine generation an index refresh can add unrelated ways.
  // Keep a trace only when the edge mapping that proved it is identical.
  for (const key of cache.keys()) {
    const span = spans.get(key);
    if (
      !span ||
      (deps.previousMap &&
        deps.previousMap !== deps.waysToEdges &&
        !isDeepStrictEqual(deps.previousMap.get(span.wayId), deps.waysToEdges.get(span.wayId)))
    )
      cache.delete(key);
  }
  return resolveTraces(spans, cache, deps, (span, options) => trace(span, options, "speed"));
}

export async function resolveTraces(
  spans: Map<string, BoundSpan>,
  cache: SpanEdgeCache,
  deps: SpanEdgesDeps,
  trace: typeof traceSpanEdges,
  deadline = Date.now() + (deps.budgetMs ?? SPAN_TRACE_BUDGET_MS),
): Promise<ResolveSpanEdgesResult> {
  const resolved = new Map<string, TracedEdge[]>();
  const todo: Array<{ key: string; span: BoundSpan }> = [];
  let cacheHits = 0;
  for (const [key, span] of spans) {
    const hit = cache.get(key);
    if (hit === undefined) todo.push({ key, span });
    else {
      cacheHits++;
      if (hit?.length) resolved.set(key, hit);
    }
  }

  let traced = 0;
  let unanswered = 0;
  let negative = 0;
  let cursor = 0;
  // Checked before DISPATCH only: a request already in flight keeps its own
  // per-request timeout rather than being cut mid-answer.
  const worker = async (): Promise<void> => {
    while (cursor < todo.length) {
      if (Date.now() >= deadline) return;
      const item = todo[cursor++];
      if (!item) break;
      traced++;
      let edges: TracedEdge[] | null | undefined;
      try {
        edges = await trace(item.span, deps);
      } catch (err) {
        deps.logger?.warn("span-edges: trace threw", {
          wayId: item.span.wayId,
          err: err instanceof Error ? err.message : String(err),
        });
        edges = undefined;
      }
      // Unanswered: leave the cache untouched so the next cycle asks again.
      if (edges === undefined) {
        unanswered++;
        continue;
      }
      // `null` is the canonical negative, so an empty array stores as one.
      const accepted = edges !== null && edges.length > 0 ? edges : null;
      cache.set(item.key, accepted);
      if (accepted) resolved.set(item.key, accepted);
      else negative++;
    }
  };
  const workers = Math.min(Math.max(deps.concurrency ?? DEFAULT_CONCURRENCY, 1), todo.length);
  await Promise.all(Array.from({ length: workers }, () => worker()));

  return { resolved, traced, unanswered, negative, skippedBudget: todo.length - traced, cacheHits };
}

function parseCachedEdges(value: unknown): TracedEdge[] | null {
  if (!Array.isArray(value)) return null;
  const edges: TracedEdge[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") return null;
    const edge = entry as Record<string, unknown>;
    if (
      "portion" in edge ||
      typeof edge.forward !== "boolean" ||
      !Number.isInteger(edge.level) ||
      !Number.isInteger(edge.tile) ||
      !Number.isInteger(edge.index)
    ) {
      return null;
    }
    edges.push({
      forward: edge.forward,
      level: edge.level as number,
      tile: edge.tile as number,
      index: edge.index as number,
    });
  }
  // An empty array would read as "traced, nothing accepted" anyway; store the
  // canonical negative form so the cache has one representation for it.
  return edges.length > 0 ? edges : null;
}

/** Reads the persisted cache; a missing or unreadable file simply means "cold". */
export async function loadSpanEdgeCache(path: string): Promise<SpanEdgeCache> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch {
    return new Map();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return new Map();
  const cache: SpanEdgeCache = new Map();
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (value !== null && !Array.isArray(value)) continue;
    cache.set(key, value === null ? null : parseCachedEdges(value));
  }
  return cache;
}

/** Persists only the keys still referenced this cycle, so lifted closures fall out of the cache. */
export async function saveSpanEdgeCache(
  path: string,
  cache: SpanEdgeCache,
  keepKeys: Iterable<string>,
): Promise<void> {
  const out: Record<string, TracedEdge[] | null> = {};
  for (const key of keepKeys) {
    if (cache.has(key)) out[key] = cache.get(key) ?? null;
  }
  await atomicWriteFile(path, JSON.stringify(out), {
    durability: "visibility",
    createParentDirectory: true,
  });
}
