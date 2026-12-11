import type {
  BBox,
  RoadConditionAttribution,
  RoadConditionBindingDetail,
  RoadConditionEvent,
  RoadConditionsQuery,
  RoadFlowQuery,
  RoadFlowSegment,
} from "@openmapx/core";
import type { OperationalEvidence } from "./operational-evidence.js";

export type {
  LocalizedText,
  RoadConditionAttribution,
  RoadConditionBinding,
  RoadConditionBindingDetail,
  RoadConditionEffect,
  RoadConditionEvent,
  RoadConditionRoadRef,
  RoadConditionSchedule,
  RoadConditionSeverityLabel,
  RoadConditionsQuery,
  RoadConditionValidity,
  RoadFlowQuery,
  RoadFlowSegment,
} from "@openmapx/core";

/**
 * Pluggable "road conditions" capability. Multiple integrations implement this
 * — installed road-conditions providers, or live third-party APIs
 * (TomTom/HERE/Waze) — and the first-party
 * `road-conditions` orchestrator merges them behind one `/events` route consumed
 * by both the map overlay and turn-by-turn navigation.
 *
 * Providers map their native shape onto `RoadConditionEvent`; consumers depend
 * only on this contract, never on any provider's package.
 */
export interface RoadConditionsProvider {
  /** The OpenMapX integration id (e.g. "road-conditions-provider"). */
  readonly id: string;
  /** Provider-level attribution (per-event `attribution` takes precedence). */
  readonly attribution?: RoadConditionAttribution[];
  /** When set, the orchestrator skips this provider for non-overlapping bboxes. */
  readonly coverage?: { bbox: BBox } | { all: true };
  getOperationalEvidence?(): Promise<OperationalEvidence>;
  /**
   * The situations in the box. Reject when they cannot be known (the source is
   * unreachable, or not read yet after a start): an empty list asserts that
   * the road is clear, and navigation and caches take it as such.
   */
  getEvents(bbox: BBox, opts?: RoadConditionsQuery): Promise<RoadConditionEvent[]>;
  /** Every situation in the box with each effect's routing evidence; reject anything
   * incomplete. Display-only lists cannot establish routing coverage. */
  getRoutingEvents?(bbox: BBox): Promise<{ complete: true; events: RoadConditionEvent[] }>;

  /**
   * Optional live speed/congestion segments for the traffic-flow overlay.
   * Rejects, like `getEvents`, when the flow cannot be known.
   */
  getFlow?(bbox: BBox, opts?: RoadFlowQuery): Promise<RoadFlowSegment[]>;

  /**
   * The graph bindings of one of this provider's situations, with why each
   * stands as it does; null when the situation is unknown, withdrawn or of a
   * source in `excludedSourceIds`.
   */
  getBindings?(
    eventId: string,
    opts?: { excludedSourceIds?: string[] },
  ): Promise<RoadConditionBindingDetail | null>;
}
