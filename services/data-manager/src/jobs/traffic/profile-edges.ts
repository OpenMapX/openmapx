import { type BoundSpan, edgeKey } from "./conditions-to-edges.js";
import { HOURS_PER_WEEK } from "./predicted-encode.js";
import type { PredictedProfile } from "./road-conditions-documents.js";
import {
  resolveTraces,
  SPAN_TRACE_BUDGET_MS,
  type SpanEdgeCache,
  type SpanEdgesDeps,
  type TracedEdge,
  traceSpanEdges,
} from "./span-edges.js";
import type { WayEdge } from "./ways-to-edges.js";

type Piece = { profile: PredictedProfile; from: number; to: number };
type EdgeProfile = Pick<PredictedProfile, "hourly" | "free_flow_kph" | "constrained_kph">;

/**
 * Split the directed edge at every observed endpoint. Take the most local
 * available measurement per hour, falling back to wider measurements and
 * finally the road's free flow. The unmeasured part never inherits a delay.
 * Valhalla accepts one prediction per edge, so sum elapsed times first.
 */
export function combineProfiles(pieces: Piece[]): EdgeProfile | null {
  const first = pieces[0];
  if (!first) return null;
  if (pieces.length === 1 && first.from === 0 && first.to === 1) return first.profile;
  const free = first.profile.free_flow_kph;
  // Bound the partition work for an untrusted feed. A directed way has
  // one free-flow reference and each stretch has one weekly profile.
  if (pieces.length > 64 || !(free > 0) || pieces.some((p) => p.profile.free_flow_kph !== free))
    return null;
  const cuts = [...new Set([0, 1, ...pieces.flatMap((p) => [p.from, p.to])])].sort((a, b) => a - b);
  const width = ({ profile: p }: Piece) => (p.to_fraction ?? 1) - (p.from_fraction ?? 0);
  pieces.sort(
    (a, b) =>
      width(a) - width(b) || (a.profile.from_fraction ?? 0) - (b.profile.from_fraction ?? 0),
  );
  const slices = cuts.slice(1).map((end, i) => {
    const start = cuts[i] ?? 0;
    return { length: end - start, cover: pieces.filter((p) => p.from <= start && p.to >= end) };
  });
  const speed = (hour: number) => {
    let time = 0;
    let measured = false;
    for (const { length, cover } of slices) {
      let kph = free;
      for (const { profile } of cover) {
        const value = profile.hourly[hour];
        if (value == null) continue;
        kph = value > 0 ? value : 5;
        measured = true;
        break;
      }
      time += length / kph;
    }
    return measured ? 1 / time : null;
  };
  const hourly = Array.from({ length: HOURS_PER_WEEK }, (_, hour) => speed(hour));
  // Mirror the publisher's daytime median on the combined hours. The median
  // of each part separately can describe times that never coincided.
  const daytime = hourly
    .filter((v, i): v is number => v !== null && i % 24 >= 7 && i % 24 <= 19)
    .sort((a, b) => a - b);
  const mid = Math.floor(daytime.length / 2);
  const upper = daytime[mid] ?? free;
  const constrained = daytime.length % 2 ? upper : ((daytime[mid - 1] ?? free) + upper) / 2;
  return { free_flow_kph: free, constrained_kph: constrained, hourly };
}

/** Trace against the serving graph for this bake only. A timeout is not a
 * negative match and should not replace a good bake with a truncated one. */
export async function profileEdges(
  profiles: PredictedProfile[],
  deps: SpanEdgesDeps,
  trace = traceSpanEdges,
) {
  const spans = new Map<string, BoundSpan>();
  const targets = new Map<PredictedProfile, TracedEdge[]>();
  const keys = new Map<PredictedProfile, string>();
  const seen = new Set<string>();
  let resolvable = 0;
  let scanned = 0;
  for (const p of profiles) {
    if (++scanned % 4096 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    const wayId = Number(p.way_id);
    if (!Number.isSafeInteger(wayId) || wayId <= 0) continue;
    const edges = deps.waysToEdges.get(wayId);
    if (!edges?.length) continue;
    resolvable++;
    const key = `${wayId}:${p.dir}:${p.from_fraction ?? 0}:${p.to_fraction ?? 1}`;
    if (seen.has(key)) throw new Error("Duplicate predicted profile for a directed stretch");
    seen.add(key);
    if (p.geometry) {
      if (!edges.some((edge) => edge.forward === (p.dir === "f"))) continue;
      spans.set(key, {
        wayId,
        dir: p.dir,
        startFraction: p.from_fraction,
        endFraction: p.to_fraction,
        geometry: p.geometry,
      });
      keys.set(p, key);
    } else {
      targets.set(
        p,
        edges.filter((edge) => edge.forward === (p.dir === "f")),
      );
    }
  }

  // Cache both matches and definitive mismatches. Only unanswered requests
  // get a second attempt, sharing the original pass's dispatch deadline.
  const cache: SpanEdgeCache = new Map();
  const deadline = Date.now() + (deps.budgetMs ?? SPAN_TRACE_BUDGET_MS);
  // Sample only the last pass. Omit response bodies and exception text.
  const examples: Record<string, unknown>[] = [];
  const resolve = () => {
    examples.length = 0;
    const logger = {
      warn(message: string, detail?: Record<string, unknown>) {
        if (examples.length < 3) {
          const { wayId, status, code } = detail ?? {};
          examples.push({ message, wayId, status, code });
        }
      },
    };
    return resolveTraces(
      spans,
      cache,
      { ...deps, logger },
      (span, options) => trace(span, options, "profile"),
      deadline,
    );
  };
  let traces = await resolve();
  let unmatched = traces.negative;
  if (traces.unanswered && !traces.skippedBudget && Date.now() < deadline) {
    traces = await resolve();
    unmatched += traces.negative;
  }
  if (traces.skippedBudget || traces.unanswered) {
    deps.logger?.warn("bake-predicted: incomplete trace pass", {
      stretches: spans.size,
      unanswered: traces.unanswered,
      skippedBudget: traces.skippedBudget,
      examples,
    });
    throw new Error("Incomplete predicted traffic trace pass");
  }
  if (unmatched)
    deps.logger?.warn("bake-predicted: skipped unmatched stretches", {
      stretches: spans.size,
      unmatched,
    });
  const groups = new Map<string, { edge: WayEdge; pieces: Piece[] }>();
  for (const p of profiles) {
    const key = keys.get(p);
    const edges = key ? traces.resolved.get(key) : targets.get(p);
    if (!edges?.length) continue;
    for (const edge of edges) {
      const id = edgeKey(edge);
      let group = groups.get(id);
      if (!group) {
        group = { edge, pieces: [] };
        groups.set(id, group);
      }
      group.pieces.push({ profile: p, from: edge.portion?.from ?? 0, to: edge.portion?.to ?? 1 });
    }
  }
  return { groups, resolvable };
}
