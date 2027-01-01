import type { ContributingRecord, FieldContributors } from "@openmapx/mobility-core/contributors";
import type { Licensing } from "@openmapx/mobility-core/licensing";
import type { Geometry, LineString } from "geojson";
import type {
  RoadConditionEffect,
  VehicleApplicability,
} from "../road-conditions/roadConditionEffects";

export type { RoadConditionEffect, VehicleApplicability };

/** A text in every language its publisher wrote it in, the publisher's own first. */
export type LocalizedText = { lang: string; text: string }[];

/**
 * How severe a situation is, by its impact on traffic, mildest first. `none`
 * is a declared rating of no impact, not a missing one: that is `unknown`.
 */
export type RoadConditionSeverityLabel =
  "none" | "minor" | "moderate" | "major" | "critical" | "unknown";

/** Every severity label, mildest first, `unknown` last. */
export const ROAD_CONDITION_SEVERITY_LABELS = [
  "none",
  "minor",
  "moderate",
  "major",
  "critical",
  "unknown",
] as const satisfies readonly RoadConditionSeverityLabel[];

/** Per-event provenance, carried through to attribution UI + legal tables. */
export interface RoadConditionAttribution {
  /** Human-readable provider/feed name (e.g. "NDW", "TomTom"). */
  provider: string;
  licensing?: Licensing;
  url?: string;
  /** Credit identity when the record's source is a catalogue child of this feed. */
  sourceId?: string;
  /** Additional publisher notice required whenever this incident is displayed. */
  notice?: string;
}

export interface RoadConditionRoadRef {
  ref?: string;
  name?: LocalizedText;
  /** OSM-style road class (motorway, trunk, primary, …). */
  class?: string;
  from?: string;
  to?: string;
}

/**
 * Which way of a road a situation affects, mirroring the conditions model's
 * `DirectionRef`. `value` is read against `basis`: `road_reference`,
 * `alert_c` and `openlr` name a reference axis (positive = increasing
 * reference); `geometry` the order its location's line is drawn in, first
 * coordinate to last; `unknown` an axis nobody identified. `loop` names the
 * carriageway of a ring road, `toward` the place it leads to.
 */
export interface RoadConditionDirection {
  value: string;
  basis?: string;
  compass?: string;
  bearingDeg?: number;
  loop?: string;
  toward?: string;
  text?: string;
}

/**
 * A recurring validity rule, shaped after schema.org `Schedule`
 * (https://schema.org/Schedule). Local fields (`startTime`, `startDate`/
 * `endDate`, `byDay`) are interpreted in `scheduleTimezone` (an IANA name), so
 * the rule is DST-correct and self-describing. `duration` is the authoritative
 * occurrence length (overnight-safe, e.g. "PT9H"); `endTime` is an optional
 * human-readable convenience. Mirrors the conditions model's `Schedule`.
 */
export interface RoadConditionSchedule {
  /** ISO 8601 duration between occurrences: "P1D" daily, "P1W" weekly. */
  repeatFrequency?: string;
  repeatCount?: number;
  /** Local ISO date the recurrence starts / last starts. */
  startDate?: string;
  endDate?: string;
  /** Local time-of-day each occurrence starts ("HH:MM"[:SS]). */
  startTime?: string;
  /** Optional local end time-of-day (human-readable; `duration` is authoritative). */
  endTime?: string;
  /** ISO 8601 duration of each occurrence, e.g. "PT9H". */
  duration?: string;
  /** Days of week as two-letter iCal codes (SU MO TU WE TH FR SA). */
  byDay?: string[];
  byMonth?: number[];
  byMonthDay?: number[];
  exceptDate?: string[];
  /** IANA timezone the local fields above are expressed in. */
  scheduleTimezone: string;
}

/**
 * When a situation (or one of its effects) holds: the source's declared
 * lifecycle, its outer bounds, and recurring windows inside them. Only an
 * `active` lifecycle lets the window decide; whether it holds at an instant
 * is `validityHoldsAt`, never `status` alone.
 */
export interface RoadConditionValidity {
  status: "planned" | "active" | "suspended" | "ended" | "cancelled" | "unknown";
  /** Why an ended record ended (`source_ended`, `withdrawn_from_feed`, `expired`, …). */
  endedReason?: string;
  start?: string;
  end?: string;
  estimatedEnd?: string;
  /** In effect only inside one of these windows. */
  periods?: RoadConditionSchedule[];
  /** Never in effect inside these windows. */
  exceptions?: RoadConditionSchedule[];
}

/** How well an effect was bound to the road graph; only `exact` and `likely` route. */
export type RoadConditionBindingStatus =
  | "exact"
  | "likely"
  | "ambiguous"
  | "unresolved"
  | "no_coverage"
  | "not_applicable"
  | "unattempted"
  | "obsolete"
  | "invalid";

/**
 * Why a location was not bound to the road graph, or why its binding was kept
 * off routing, as the OpenConditions resolver records it. A producer may add
 * reasons; a reader labels the ones listed here and shows any other plainly.
 */
export const ROAD_CONDITION_BINDING_REASONS = [
  "no_candidates",
  "no_path",
  "low_coverage",
  "disconnected_geometry",
  "subgraph_too_large",
  "resolver_error",
  "conflicting_direction",
  "direction_undecided",
  "outside_regions",
  "area_type",
  "polygon_geometry",
  "location_not_exact",
] as const;

/** A graph binding of a situation's place or of one effect, and why it stands as it does. */
export interface RoadConditionBinding {
  status: string;
  /** A machine reason (`ROAD_CONDITION_BINDING_REASONS` and any later one), or null. */
  reason: string | null;
}

/**
 * The bindings of one situation: its own place's, and each effect's with a
 * place or direction of its own, by effect id.
 */
export interface RoadConditionBindingDetail {
  situation: RoadConditionBinding | null;
  effects: Record<string, RoadConditionBinding>;
}

/**
 * Versioned routing evidence of one effect of one record revision, as
 * OpenConditions publishes it: where it is bound, under which rights, until
 * when. snake_case matches the OC wire contract.
 */
export interface RoadConditionRoutingEvidence {
  schema_version: 2;
  record_class: "situation";
  record_id: string;
  effect_id: string;
  record_revision: number;
  /** The record revision the binding resolved. */
  binding_revision: number;
  effect_kind: string;
  graph_generation: string;
  resolver_version: string;
  source_id: string;
  child_source_id: string | null;
  source_license: string;
  license_url: string | null;
  attribution: string | null;
  record_url: string | null;
  source_checked_at: string;
  fresh_until: string;
  expires_at: string | null;
  valid_from: string | null;
  valid_to: string | null;
  next_transition_at: string | null;
  direction_mode: "forward" | "reverse" | "both" | "unknown";
  applicability: VehicleApplicability;
  rights: {
    source_redistribution: "yes" | "no" | "unknown";
    derived_redistribution: "yes" | "no" | "unknown";
    commercial_use: "yes" | "no" | "unknown";
    attribution_required: "yes" | "no" | "unknown";
    retention: "yes" | "no" | "unknown";
    evidence_origin: string | null;
    evidence_version: string | null;
    reviewed_at: string | null;
  };
  segments: Array<{
    segment_id: string;
    direction: "forward" | "reverse";
    from_fraction: number;
    to_fraction: number;
  }>;
  binding_status: RoadConditionBindingStatus;
  reason_codes: string[];
  evaluated_at: string;
}

/**
 * One road situation (an incident, works, a closure, a hazard) as a
 * road-conditions provider publishes it: classified by the conditions
 * registry (`kind`/`type`/`subtype`), with what it does to traffic as typed
 * `effects`. Consumers read the effects (`closesRoadForCars`, `speedCapKph`,
 * `effectInForceAt`, …), never a summary of them.
 */
export interface RoadConditionEvent extends ContributingRecord {
  /** Globally unique, provider-prefixed (e.g. "oc:situation:nl-ndw:RWS01_…"). */
  id: string;
  /** Upstream feed/source id (e.g. "nl-ndw", "ca-bc-drivebc"). */
  source: string;
  /** OpenMapX integration id that produced it: stamped by the orchestrator. */
  provider: string;
  /**
   * Provider-supplied display relationship for situations split from one
   * source situation. It is not a canonical id, deduplication key, or routing input.
   */
  groupId?: string;
  /** Registry kind (incident, roadworks, closure, restriction, …). */
  kind: string;
  /** Registry type within the kind (accident, works, closure, …). */
  type: string;
  subtype?: string;
  severity: { label: RoadConditionSeverityLabel; level?: number };
  certainty: "observed" | "likely" | "possible" | "unlikely" | "unknown";
  /** Happening now, announced for later, or a forecast. */
  temporality: "live" | "scheduled" | "forecast";
  /** Scheduled work rather than an unplanned incident; orthogonal to timing. */
  planned: boolean;
  headline?: LocalizedText;
  description?: LocalizedText;
  /** WGS84 [lon,lat] geometry. */
  geometry: Geometry;
  roads?: RoadConditionRoadRef[];
  direction?: RoadConditionDirection;
  validity: RoadConditionValidity;
  effects: RoadConditionEffect[];
  /** `feed` = an authoritative official source, `crowd` = user reports. */
  origin: "feed" | "crowd" | "federation" | "derived";
  /** A crowd situation's evidence: how far it was corroborated, whether it may route. */
  evidence?: { state: string; confidenceScore?: number; routingEligible?: boolean };
  attribution: RoadConditionAttribution;
  /** When the source last changed the situation. */
  updatedAt?: string;
  fetchedAt: string;
  expiresAt?: string;
  /**
   * Routing evidence per effect id. A provider's routing read carries it or
   * fails; a display read carries it when it could be read. An effect without
   * evidence has no current, authorized binding and never routes.
   */
  routingEvidence?: Record<string, RoadConditionRoutingEvidence>;
}

/**
 * What a reader does with road conditions: shows them, warns a traveller of
 * them (spoken, on screen or by asking for a way around them) or plans routes
 * by them. A source can permit one and not another, so none follows from another.
 */
export const ROAD_CONDITION_USES = ["display", "alerts", "routing"] as const;
export type RoadConditionUse = (typeof ROAD_CONDITION_USES)[number];

export interface RoadConditionsQuery {
  /** Original sources excluded before provider-side representative selection. */
  excludedSourceIds?: string[];
  /** Registry kind codes; a situation must be of one of them. */
  kinds?: string[];
  /** Registry kind codes; a situation must be of none of them. */
  excludeKinds?: string[];
  /** Bare registry type codes (`accident`, not `incident.accident`), AND-ed with `kinds`. */
  types?: string[];
  minSeverity?: RoadConditionSeverityLabel;
  /**
   * Keep only situations starting within the next `n` days (`0` = active now).
   * Undefined means no temporal filter. Routing must keep it undefined: it
   * evaluates validity at the chosen travel time and needs future closures.
   */
  horizonDays?: number;
}

export interface RoadFlowSegment {
  /** Captured suppliers of individual displayed values, not rights dependencies. */
  fieldContributors?: FieldContributors;
  /** segment_id */
  id: string;
  geometry: LineString;
  currentSpeedKph?: number;
  freeFlowSpeedKph?: number;
  /** 0..~1.2 */
  speedRatio?: number;
  los: "free_flow" | "heavy" | "queuing" | "stationary" | "blocked" | "unknown";
  confidence: "measured" | "estimated" | "typical" | "unknown";
  direction: "f" | "b";
  /** ref */
  roads?: string;
  source?: string;
  /** ISO */
  observedAt?: string;
}

export interface RoadFlowQuery {
  minLos?: string;
}

/**
 * A stretch of one route where traffic is worse (or better) than free flow,
 * expressed as metres along the polyline that was submitted. The client slices
 * that polyline by these offsets, so the painted band lands exactly on the
 * drawn line rather than on the road segment's own geometry.
 */
export interface RouteFlowSpan {
  /** Preserved from the selected segment through projection and progress clipping. */
  fieldContributors?: FieldContributors;
  startMeters: number;
  endMeters: number;
  los: RoadFlowSegment["los"];
  speedRatio?: number;
  confidence: RoadFlowSegment["confidence"];
  currentSpeedKph?: number;
  freeFlowSpeedKph?: number;
}

/** One route submitted for flow matching. `id` is echoed back on the response. */
export interface RouteFlowInput {
  id: string;
  geometry: [number, number][];
}

export interface RouteFlowResponse {
  routes: Array<{ id: string; spans: RouteFlowSpan[] }>;
}
