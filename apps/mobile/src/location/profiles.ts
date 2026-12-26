import { Platform } from "react-native";
import type { LocationProfile } from "./LocationDriver";

/**
 * Requested location cadences per travel mode.
 *
 * These are *requests*, not promises: both operating systems batch, defer and
 * throttle updates according to their own power policy. Reliability is
 * deliberately preferred over battery in the first field build, and automatic
 * pausing is disabled for every mode — a paused navigation session is
 * indistinguishable from a broken one.
 *
 * Deferred updates are not requested anywhere: they may delay a cue, and no
 * physical-device evidence yet exists to show they are safe.
 *
 * Ground profiles have no distance filter. Between fixes, ground guidance
 * estimates the position from the last known speed, so it needs the fixes that
 * keep arriving while the user stands still: with a filter, waiting at a red
 * light looks like driving into a tunnel.
 *
 * The distance filters of the transit profiles are iOS's. Android requests every
 * profile with no distance filter, so updates arrive on the time interval even
 * while the user stands still. A backgrounded Android app's JavaScript timers do
 * not fire, even under the location foreground service, and changing the profile
 * there is not allowed (see `backgroundSafeDriver.ts`), so a time-driven batch is
 * the only dependable wake-up: it is what releases the stream after an arrival.
 * iOS ignores the time interval, and keeps JavaScript timers running while the
 * location stream runs, so transit, which does not estimate a position from
 * speed, keeps its filters there.
 */

export const LOCATION_PROFILE_KINDS = [
  "driving",
  "motorcycle",
  "cycling",
  "walking",
  "transit-cruise",
  "transit-near-event",
] as const;

export type LocationProfileKind = (typeof LOCATION_PROFILE_KINDS)[number];

const PROFILES: Record<LocationProfileKind, LocationProfile> = {
  driving: Object.freeze({
    accuracy: "navigation",
    timeIntervalMs: 1_000,
    distanceIntervalMeters: 0,
    activityType: "automotive-navigation",
    pausesUpdatesAutomatically: false,
  }),
  motorcycle: Object.freeze({
    accuracy: "navigation",
    timeIntervalMs: 1_000,
    distanceIntervalMeters: 0,
    activityType: "automotive-navigation",
    pausesUpdatesAutomatically: false,
  }),
  cycling: Object.freeze({
    accuracy: "navigation",
    timeIntervalMs: 1_500,
    distanceIntervalMeters: 0,
    activityType: "fitness",
    pausesUpdatesAutomatically: false,
  }),
  walking: Object.freeze({
    accuracy: "high",
    timeIntervalMs: 2_500,
    distanceIntervalMeters: 0,
    activityType: "other-navigation",
    pausesUpdatesAutomatically: false,
  }),
  // Riding between transfers needs only enough resolution to keep the leg
  // banner honest, so the cadence drops until an event approaches.
  "transit-cruise": Object.freeze({
    accuracy: "high",
    timeIntervalMs: 10_000,
    distanceIntervalMeters: 25,
    activityType: "other-navigation",
    pausesUpdatesAutomatically: false,
  }),
  // Approaching a walking segment, transfer or the alighting stop: this is when
  // a missed cue actually costs the user a stop.
  "transit-near-event": Object.freeze({
    accuracy: "high",
    timeIntervalMs: 3_000,
    distanceIntervalMeters: 10,
    activityType: "other-navigation",
    pausesUpdatesAutomatically: false,
  }),
};

const ANDROID_PROFILES = Object.fromEntries(
  Object.entries(PROFILES).map(([kind, profile]) => [
    kind,
    Object.freeze({ ...profile, distanceIntervalMeters: 0 }),
  ]),
) as Record<LocationProfileKind, LocationProfile>;

export function profileFor(
  kind: LocationProfileKind,
  os: "ios" | "android" = Platform.OS === "android" ? "android" : "ios",
): LocationProfile {
  const profile = (os === "android" ? ANDROID_PROFILES : PROFILES)[kind];
  if (!profile) throw new Error(`unknown location profile: ${String(kind)}`);
  return profile;
}

/**
 * The profile a session starts with: its travel mode for ground guidance, the
 * cruising cadence for transit (whose batch logic tightens it near an event).
 */
export function initialProfileFor(
  session:
    | { kind: "ground"; payload: { startPackage: { mode: string } } }
    | { kind: "transit" }
    | null,
): LocationProfileKind {
  if (!session || session.kind === "transit") return session ? "transit-cruise" : "driving";
  const mode = session.payload.startPackage.mode;
  return mode === "walking" || mode === "cycling" || mode === "motorcycle" ? mode : "driving";
}
