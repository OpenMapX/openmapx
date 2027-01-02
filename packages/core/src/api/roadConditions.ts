import { parseContributors } from "@openmapx/mobility-core/contributors";
import { parseLicensing } from "@openmapx/mobility-core/licensing";
import {
  readRoadConditionEffects,
  roadConditionValiditySchema,
} from "../road-conditions/roadConditionEffects";
import type { BBox } from "../types/geometry";
import {
  type LocalizedText,
  ROAD_CONDITION_SEVERITY_LABELS,
  type RoadConditionEvent,
  type RoadConditionRoadRef,
  type RoadConditionSeverityLabel,
  type RoadConditionUse,
  type RouteFlowInput,
  type RouteFlowResponse,
  type RouteFlowSpan,
} from "../types/roadConditions";
import { type ApiClient, type ApiRequestOptions, apiClient, isApiClientError } from "./client";
import { API_ENDPOINTS } from "./endpoints";

export interface FetchRoadConditionsOptions {
  /** Registry kind codes. */
  kinds?: string[];
  /** Registry type codes. */
  types?: string[];
  minSeverity?: RoadConditionSeverityLabel;
  /**
   * Keep only conditions in effect within the next `n` days (`0` = active now).
   * Omit for no temporal filter: navigation relies on that, since it evaluates
   * validity at the chosen travel time and must still see future closures.
   */
  horizonDays?: number;
  /** What the conditions are read for; `display` by default. Only `alerts` may warn a traveller. */
  use?: RoadConditionUse;
  /** Abort an obsolete viewport/route request without publishing stale data. */
  signal?: AbortSignal;
  /** Reaches a trip's own server; the page's by default. */
  client?: ApiClient;
}

export interface FetchRoadConditionsResult {
  events: RoadConditionEvent[];
  ok: boolean;
  /** The area holds more than `events`; what closes a road was kept first. */
  truncated?: true;
  /** Some provider observations could not be included. */
  partial?: true;
  /** The instance has no source of road conditions, so there was nothing to ask. */
  noSource?: true;
}

export interface RoadConditionFeature {
  geometry?: RoadConditionEvent["geometry"] | null;
  properties?: Record<string, unknown> | null;
}

interface RoadConditionFeatureCollection {
  features?: RoadConditionFeature[];
  truncated?: unknown;
  partial?: unknown;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/**
 * A genuine `{ type: "FeatureCollection", features: [] }` must read as
 * `ok: true` with zero events: that is the whole point of distinguishing it
 * from a failed aggregation (see `fetchRoadConditionsWithStatus`). So the only
 * shapes this rejects are ones a well-formed response could never take: a
 * non-object body, or a `features` field present but not an array.
 */
function isWellFormedFeatureCollection(v: unknown): v is RoadConditionFeatureCollection {
  if (typeof v !== "object" || v === null) return false;
  if (!("features" in v)) return true;
  return Array.isArray((v as { features: unknown }).features);
}

const CERTAINTIES = ["observed", "likely", "possible", "unlikely", "unknown"] as const;
const TEMPORALITIES = ["live", "scheduled", "forecast"] as const;
const ORIGINS = ["feed", "crowd", "federation", "derived"] as const;

function oneOf<T extends string>(values: readonly T[], v: unknown, fallback: T): T {
  return values.includes(v as T) ? (v as T) : fallback;
}

function object(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

function text(v: unknown): LocalizedText | undefined {
  if (!Array.isArray(v)) return undefined;
  const entries = v.filter(
    (t): t is { lang: string; text: string } =>
      !!object(t) && typeof t.lang === "string" && typeof t.text === "string",
  );
  return entries.length > 0 ? entries.map(({ lang, text }) => ({ lang, text })) : undefined;
}

/** The roads a feature names, keeping only well-typed fields: consumers call string and array methods on them. */
function roads(v: unknown): RoadConditionRoadRef[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.flatMap((raw): RoadConditionRoadRef[] => {
    const road = object(raw);
    if (!road) return [];
    const name = text(road.name);
    const ref: RoadConditionRoadRef = {
      ...(str(road.ref) ? { ref: str(road.ref) } : {}),
      ...(name ? { name } : {}),
      ...(str(road.class) ? { class: str(road.class) } : {}),
      ...(str(road.from) ? { from: str(road.from) } : {}),
      ...(str(road.to) ? { to: str(road.to) } : {}),
    };
    return Object.keys(ref).length > 0 ? [ref] : [];
  });
  return out.length > 0 ? out : undefined;
}

function direction(v: unknown): RoadConditionEvent["direction"] {
  const d = object(v);
  const value = str(d?.value);
  if (!d || !value) return undefined;
  const bearing = d.bearingDeg;
  return {
    value,
    ...(str(d.basis) ? { basis: str(d.basis) } : {}),
    ...(str(d.compass) ? { compass: str(d.compass) } : {}),
    ...(typeof bearing === "number" && Number.isFinite(bearing) ? { bearingDeg: bearing } : {}),
    ...(str(d.loop) ? { loop: str(d.loop) } : {}),
    ...(str(d.toward) ? { toward: str(d.toward) } : {}),
    ...(str(d.text) ? { text: str(d.text) } : {}),
  };
}

/**
 * One transported situation, read back into the contract. A feature without
 * an id, a classification or a readable validity is dropped: it cannot be
 * shown truthfully. Effects are validated one by one; an unreadable effect
 * stays as `unsupported` restriction evidence rather than vanishing. An
 * unknown origin reads as `crowd`, which never routes on its own.
 */
export function roadConditionFeatureToEvent(
  feature: RoadConditionFeature,
): RoadConditionEvent | null {
  const p = feature.properties ?? {};
  const id = str(p.id);
  const kind = str(p.kind);
  const type = str(p.type);
  const validity = roadConditionValiditySchema.safeParse(p.validity);
  if (!feature.geometry || !id || !kind || !type || !validity.success) return null;
  const severity = object(p.severity);
  const attribution = object(p.attribution);
  const evidence = object(p.evidence);
  const roadRefs = roads(p.roads);
  const affectedDirection = direction(p.direction);
  const contributors = parseContributors(p.contributors);
  const headline = text(p.headline);
  const description = text(p.description);
  return {
    id,
    ...(contributors === undefined ? {} : { contributors }),
    source: str(p.source) ?? "",
    provider: str(p.provider) ?? "",
    ...(str(p.groupId) ? { groupId: str(p.groupId) } : {}),
    kind,
    type,
    ...(str(p.subtype) ? { subtype: str(p.subtype) } : {}),
    severity: {
      label: oneOf(ROAD_CONDITION_SEVERITY_LABELS, severity?.label, "unknown"),
      ...(typeof severity?.level === "number" ? { level: severity.level } : {}),
    },
    certainty: oneOf(CERTAINTIES, p.certainty, "unknown"),
    temporality: oneOf(TEMPORALITIES, p.temporality, "live"),
    planned: p.planned === true,
    ...(headline ? { headline } : {}),
    ...(description ? { description } : {}),
    geometry: feature.geometry,
    ...(roadRefs ? { roads: roadRefs } : {}),
    ...(affectedDirection ? { direction: affectedDirection } : {}),
    validity: validity.data,
    effects: readRoadConditionEffects(p.effects),
    origin: oneOf(ORIGINS, p.origin, "crowd"),
    ...(evidence && typeof evidence.state === "string"
      ? { evidence: evidence as RoadConditionEvent["evidence"] }
      : {}),
    attribution: {
      provider: str(attribution?.provider) ?? "",
      ...(parseLicensing(attribution?.licensing)
        ? { licensing: parseLicensing(attribution?.licensing) }
        : {}),
      ...(str(attribution?.url) ? { url: str(attribution?.url) } : {}),
      ...(str(attribution?.sourceId) ? { sourceId: str(attribution?.sourceId) } : {}),
      ...(str(attribution?.notice) ? { notice: str(attribution?.notice) } : {}),
    },
    ...(str(p.updatedAt) ? { updatedAt: str(p.updatedAt) } : {}),
    fetchedAt: str(p.fetchedAt) ?? "",
    ...(str(p.expiresAt) ? { expiresAt: str(p.expiresAt) } : {}),
    ...(object(p.routingEvidence)
      ? { routingEvidence: p.routingEvidence as RoadConditionEvent["routingEvidence"] }
      : {}),
  };
}

/**
 * Success ceiling for a road-conditions reply, derived from the server's cap
 * of 3,000 situations per reply at the density OpenConditions pages them:
 * 1,000 situations to a page under the host's 8 MiB JSON ceiling, so 3,000
 * come to 24 MiB, plus one routing-evidence read under that ceiling (32 MiB).
 * The reply restates each situation with its contributors, so it allows
 * twice that. A reply above the ceiling reads as a failed refresh.
 */
const MAX_ROAD_CONDITIONS_REPLY_BYTES = 64 * 1024 * 1024;

/**
 * Fetch road-condition events with an explicit transport status. This lets
 * interactive overlays retain their last good data when a refresh fails.
 */
export async function fetchRoadConditionsWithStatus(
  bbox: BBox,
  opts?: FetchRoadConditionsOptions,
): Promise<FetchRoadConditionsResult> {
  try {
    const params: Record<string, string> = { bbox: bbox.join(",") };
    if (opts?.kinds && opts.kinds.length > 0) params.kinds = opts.kinds.join(",");
    if (opts?.types && opts.types.length > 0) params.types = opts.types.join(",");
    if (opts?.minSeverity) params.minSeverity = opts.minSeverity;
    // `0` is a meaningful horizon ("active now"), so test for presence.
    if (opts?.horizonDays != null) params.horizonDays = String(opts.horizonDays);
    if (opts?.use) params.use = opts.use;
    const client = opts?.client ?? apiClient;
    const raw = await client.get<unknown>(API_ENDPOINTS.roadConditions, params, {
      maxBytes: MAX_ROAD_CONDITIONS_REPLY_BYTES,
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });
    if (!isWellFormedFeatureCollection(raw)) return { ok: false, events: [] };
    return {
      ok: true,
      events: (raw.features ?? [])
        .map(roadConditionFeatureToEvent)
        .filter((e): e is RoadConditionEvent => e !== null),
      ...(raw.partial === true ? { partial: true as const } : {}),
      ...(raw.truncated === true ? { truncated: true as const } : {}),
    };
  } catch (error) {
    const noSource =
      isApiClientError(error) && object(error.payload)?.code === "NO_SOURCE"
        ? { noSource: true as const }
        : {};
    return { ok: false, events: [], ...noSource };
  }
}

/**
 * Live flow along each route, keyed by the id the caller submitted. Returns an
 * empty map on any failure: congestion is decoration on a route that has to
 * keep drawing without it.
 */
export async function fetchRouteFlow(
  routes: RouteFlowInput[],
  options: ApiRequestOptions = {},
): Promise<Record<string, RouteFlowSpan[]>> {
  if (routes.length === 0) return {};
  try {
    const result = await apiClient.post<RouteFlowResponse>(
      API_ENDPOINTS.roadConditionsFlowRoute,
      { routes },
      options,
    );
    const out: Record<string, RouteFlowSpan[]> = {};
    for (const entry of result.routes ?? []) out[entry.id] = entry.spans ?? [];
    return out;
  } catch {
    return {};
  }
}
