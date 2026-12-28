import type { LngLat } from "../types/geometry";
import type { RouteStep, TravelMode } from "../types/routing";

export type NavStatus = "idle" | "navigating" | "rerouting" | "arrived";
export type CameraMode = "follow" | "free" | "overview";
export type CueTier = "far" | "near" | "now";

export interface SnapResult {
  snapped: LngLat;
  alongMeters: number;
  deviationMeters: number;
  segmentIndex: number;
}

export interface ProgressResult {
  currentStepIndex: number;
  distanceToNextManeuver: number;
  distanceRemaining: number;
  durationRemaining: number;
}

export interface NavProgress extends ProgressResult {
  snapped: LngLat;
  alongMeters: number;
  /**
   * The last `alongMeters` measured on the route, neither estimated nor off it. A
   * trip restored after a reload goes on from here. Null before the first one,
   * missing in progress stored by an earlier version.
   */
  onRouteMeters?: number | null;
  /**
   * Distance along the route up to which its stops count as visited. It does not
   * follow estimated positions or ones off the route, as `alongMeters` does.
   * Missing in progress stored by an earlier version.
   */
  visitedMeters?: number;
  /** Scheduled stops still in reach. Nearby stops can be visited together, in journey order. */
  stays?: { index: number; arrivedAtMs: number }[];
  /**
   * The changes to a later pass of the route that the trip has not returned from:
   * where each began, m along the route, and the `visitedMeters` before it.
   */
  laterPasses?: { alongMeters: number; visitedMeters: number }[];
  /**
   * Whether the traveller is aboard a ferry, where nobody drives and no road is in
   * reach. Missing in progress stored by an earlier version.
   */
  onFerry?: boolean;
  deviationMeters: number;
  /**
   * Only beside the route, off it or aboard a ferry that keeps to its own course:
   * where the traveller really is, and the direction of travel, null while standing
   * or unknown.
   */
  strayed?: { coords: LngLat; heading: number | null };
  /**
   * Index of the `route.geometry` segment the snapped position lies on (0-based,
   * up to `geometry.length - 2`). Lets consumers read per-segment route data —
   * e.g. `route.segmentSpeedLimits[segmentIndex]` — for the user's exact spot.
   */
  segmentIndex: number;
  etaEpochMs: number;
  /** Travel direction at the snapped position, degrees clockwise from north. */
  bearing: number;
  /**
   * Ground speed at this fix, m/s. Prefers the GPS-reported speed; falls back to
   * an accuracy-weighted trend of real along-route fixes. Drives the
   * dead-reckoning follow camera between fixes.
   */
  speedMps: number;
  /** True while the first step of the route is shown, which says which way to set off. */
  atStart?: boolean;
}

export interface RerouteOpts {
  /** Base off-route deviation threshold (m); widened by GPS accuracy at runtime. */
  thresholdMeters: number;
  /** Accrued off-route score at which a reroute fires. */
  scoreThreshold: number;
  /** Initial debounce between reroutes (ms); grows on repeats, resets on route. */
  backoffBaseMs: number;
  /** Upper bound on the reroute debounce (ms). */
  backoffMaxMs: number;
}

/**
 * Speed-adaptive voice-cue scheduling. Each stage fires a fixed time ahead of
 * the maneuver: `farMeters`/`nearMeters` are the trigger distances at
 * `refSpeedMps` and scale UP (never down) with the current speed, so a cue that
 * lands ~400 m before a turn in town lands ~1 km before it on a motorway.
 * `ttsDelaySeconds` pads each trigger so the sentence finishes before the turn.
 */
export interface VoiceScheduleConfig {
  /** "Prepare" (far) cue distance, metres, at/below refSpeedMps. */
  farMeters: number;
  /** "Turn-in" (near) cue distance, metres, at/below refSpeedMps. */
  nearMeters: number;
  /** Speed (m/s) the far/near distances are tuned for; above it they scale up. */
  refSpeedMps: number;
  /** Lead time (s) for the imminent "now" cue. */
  nowSeconds: number;
  /** Floor (m) for the "now" cue so it still fires when nearly stopped. */
  nowFloorMeters: number;
  /** Extra lead (s) per cue covering TTS spin-up + speaking time. */
  ttsDelaySeconds: number;
}

export interface NavTickOptions {
  mode: TravelMode;
  /** Reject fixes worse than this (m) — a sanity gate, not the off-route test. */
  accuracyCapMeters: number;
  /** Fixes worse than this (m) are still used but flag "weak GPS". */
  weakGpsMeters: number;
  /** Ground speed (m/s) above which the traveller counts as moving. */
  minMovingSpeedMps: number;
  reroute: RerouteOpts;
  voice: VoiceScheduleConfig;
  /** Scales every voice trigger earlier (>1) or later (<1) per user preference. */
  announceMultiplier: number;
  arrivalThresholdMeters: number;
  /**
   * When "detailed guidance" (lane guidance, the next-step preview) becomes
   * relevant, expressed as lead TIME before the maneuver so it adapts to where
   * you're driving: a short window in the city, a long one on the motorway.
   */
  guidance: {
    /** Lead time (s) at/below the mode's reference speed. */
    leadSeconds: number;
    /** Lead time (s) at/above `highSpeedMps` — larger, for fast lane changes. */
    maxLeadSeconds: number;
    /** Speed (m/s) at which the lead reaches `maxLeadSeconds`. */
    highSpeedMps: number;
    /** Absolute floor (m) so a near-stop still shows guidance in time. */
    minMeters: number;
    /** Next-step preview: max gap (s) to the following maneuver to be worth previewing. */
    chainSeconds: number;
  };
  /** Step-advance gate: come within this distance (m) of a step's end (entry). */
  stepGateEntryMeters: number;
  /** Step-advance gate: then travel this far (m) past it before advancing (exit). */
  stepGateExitMeters: number;
  /** How far (m) this route starts from where it was asked for. Planned at sea, it starts beside the ship. */
  startOffsetMeters?: number;
}

export interface FixInput {
  coords: LngLat;
  accuracy: number;
  heading?: number | null;
  speed?: number | null;
  timestampMs: number;
  /**
   * True for a synthetic fix produced by the coasting driver during a GPS
   * outage. Advances estimated progress and voice cues, but cannot confirm
   * arrival, must not be recorded, and must not reset the last-real-fix clock
   * that decides coasting.
   */
  coasted?: boolean;
}

/** Constant-space speed-fit statistics; never a sequence of past positions. */
export interface NavigationSpeedState {
  timestampMs: number;
  weight: number;
  meanAgeSeconds: number;
  meanAlongMeters: number;
  varianceSeconds: number;
  covarianceMetersSeconds: number;
  reportedSpeedMps: number;
  reportedSpeedWeight: number;
  speedMps: number;
}

/** A position on the route, m along it, with the time it was measured at. */
export interface RoutePosition {
  alongMeters: number;
  /** Unknown for a position restored after a reload. */
  timestampMs?: number;
}

export interface NavTickState {
  /**
   * Accrued off-route evidence: +2 per off-route fix while moving, +1 while
   * slow/stopped, with an extra bump when heading the wrong way; reset to 0 once
   * back on route. A reroute fires when it reaches `reroute.scoreThreshold`.
   */
  offRouteScore: number;
  lastRerouteAtMs: number | null;
  /** Current reroute debounce (ms); grows on repeat reroutes, resets on route. 0 = use base. */
  rerouteBackoffMs: number;
  spokenCues: string[];
  /** How often the trip went back to an earlier pass of the route, where its cues are due again. */
  restarts?: number;
  /** Snapped arc-length of the previous fix, m. */
  lastAlongMeters?: number;
  /** The last position measured on the route, which the next measured one is matched against. */
  onRoute?: RoutePosition;
  /** See {@link NavProgress.visitedMeters}. */
  visitedMeters?: number;
  /** See {@link NavProgress.laterPasses}. */
  laterPasses?: NavProgress["laterPasses"];
  /**
   * Set while another pass of the route is nearer than the one the trip follows:
   * where the traveller was on both, m along the route, when that began.
   */
  otherPass?: { nearestMeters: number; currentMeters: number };
  /** Best recent approach, retained only across a short retreat on the route. */
  approachMeters?: number;
  /** Timestamp of the previous fix, ms. */
  lastFixMs?: number;
  /** See {@link NavProgress.atStart}. */
  atStart?: boolean;
  /** Accuracy-weighted speed trend from real fixes only; synthetic coasts leave it alone. */
  speedEstimate?: NavigationSpeedState;
  /** Previous raw fix position — for deriving the motion bearing when GPS heading is absent. */
  lastRaw?: LngLat;
  /** Previous perpendicular deviation (m) — for the stationary-jitter dead-band. */
  lastDeviation?: number;
  /** Timestamp a sustained U-turn started (ms), else null. */
  uTurnSinceMs?: number | null;
  /** Step currently committed by the step-advance gate (monotonic). */
  committedStepIndex?: number;
  /** Whether the committed step's end has been approached (gate entry phase). */
  reachedStepEnd?: boolean;
}

export interface VoiceCue {
  key: string;
  tier: CueTier;
  step: RouteStep;
  stepIndex: number;
  distance: number;
}

export interface NavTickResult {
  /** null when the fix was rejected (e.g. accuracy too poor). */
  progress: NavProgress | null;
  /** True when the fix was discarded because its accuracy exceeded the cap. */
  accuracyRejected: boolean;
  /** True when the fix was accepted but noisy (accuracy worse than weakGpsMeters). */
  weakGps: boolean;
  offRoute: boolean;
  needsReroute: boolean;
  arrived: boolean;
  /** The first step of the route, when it is to be said, ahead of `voiceCue`. */
  setOff?: VoiceCue;
  voiceCue: VoiceCue | null;
  /** True when the position went back to an earlier pass of the route. */
  restarted: boolean;
  nextState: NavTickState;
}
