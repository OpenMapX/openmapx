import {
  continuingRideFor,
  formatMeasurementDistance,
  isTransitRide,
  type MobileNavigationSession,
  needsTrainSectionCheck,
  REROUTE_UPDATE_REQUIRED,
  skippedRideStop,
  tripArrival,
  upcomingManeuverIndex,
} from "@openmapx/core/navigation";
import { SURFACE_FRESH_MS, type SurfaceModel, surfaceCopy, surfaceText } from "./surfaceModel";

const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : {};
const finite = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
const index = (v: unknown): number => (Number.isSafeInteger(v) && Number(v) >= 0 ? Number(v) : -1);
/** The distance as the phone banner shows it, in the trip's language. */
function distance(v: unknown, imperial: boolean, locale: "en" | "de"): string {
  const n = finite(v);
  if (n === null) return "";
  return formatMeasurementDistance(n, imperial ? "imperial" : "metric", locale);
}
/** Read only the fields the OS surface needs from the committed durable session. */
export function projectSurface(
  s: MobileNavigationSession | null,
  now: number,
): SurfaceModel | null {
  if (!s || !["active", "arrived"].includes(s.status) || s.expiresAtMs <= now) return null;
  const copy = surfaceCopy[s.locale];
  const fix = s.lastAcceptedFix;
  const observed = fix && !fix.coasted && fix.timestampMs <= now ? fix.timestampMs : 0;
  const freshnessAt = observed || s.startedAtMs;
  const fresh = observed > 0 && now - observed < SURFACE_FRESH_MS;
  let status: SurfaceModel["status"] =
    s.status === "arrived" ? "arrived" : fresh ? "active" : observed ? "stale" : "waiting";
  let instruction: string = copy.waiting;
  let title: string = s.kind === "ground" ? copy.navigation : copy.transit;
  let detail = "";
  let eventAtMs: number | null = null;
  let compactText: string = title;
  const shareUpdate = s.sharing?.updateRequired ? copy.shareUpdate : null;
  if (s.kind === "ground") {
    const progress = record(s.payload.progress);
    const route = record(s.payload.startPackage.route);
    const step = Array.isArray(route.steps)
      ? record(
          route.steps[
            upcomingManeuverIndex(Math.max(0, index(progress.currentStepIndex)), route.steps.length)
          ],
        )
      : {};
    instruction = surfaceText(step.instruction) || copy.navigation;
    compactText =
      distance(progress.distanceToNextManeuver, s.units === "imperial", s.locale) || title;
    const remaining = distance(progress.distanceRemaining, s.units === "imperial", s.locale);
    const seconds = finite(progress.durationRemaining);
    detail = [
      // On the way to the end both are the same.
      compactText === title || compactText === remaining ? "" : compactText,
      remaining,
      seconds === null ? "" : `${Math.ceil(seconds / 60)} ${copy.minutes}`,
    ]
      .filter(Boolean)
      .join(", ");
    if (
      s.payload.reroute.status === "failed" &&
      s.payload.reroute.lastFailureCode === REROUTE_UPDATE_REQUIRED
    ) {
      instruction = copy.rerouteUpdate;
      detail = "";
      compactText = copy.updateCompact;
    } else if (s.payload.coasting || fix?.coasted) {
      status = "stale";
      instruction = copy.stale;
    } else if (s.payload.offRoute || s.payload.reroute.status === "in-flight") {
      instruction = s.payload.startPackage.followsTrack ? copy.offTrack : copy.reroute;
      detail = "";
      compactText = instruction;
    } else if (s.payload.weakGps) {
      instruction = copy.gps;
      detail = "";
      compactText = copy.gpsCompact;
    } else if (shareUpdate) {
      detail = [compactText === title ? "" : compactText, shareUpdate].filter(Boolean).join(", ");
    }
  } else {
    const tick = s.payload.tickState;
    const itinerary = record(s.payload.startPackage.itinerary);
    const legs = Array.isArray(itinerary.legs) ? itinerary.legs : [];
    const leg = record(legs[tick.currentLegIndex]);
    const line = surfaceText(record(leg.route).shortName);
    const service = [line, surfaceText(leg.headsign)].filter(Boolean).join(" → ");
    title = [copy.transit, service].filter(Boolean).join(": ");
    const destination = surfaceText(
      record(tick.phase === "waiting-to-board" ? leg.from : leg.to).name,
    );
    const eventTime = Date.parse(
      String(tick.phase === "waiting-to-board" ? (leg.startTime ?? "") : (leg.endTime ?? "")),
    );
    if (Number.isFinite(eventTime) && eventTime > now && eventTime <= s.expiresAtMs)
      eventAtMs = eventTime;
    const onward = continuingRideFor(legs, tick.currentLegIndex);
    const phase =
      tick.phase === "walking"
        ? copy.walk
        : tick.phase === "waiting-to-board"
          ? copy.board
          : tick.phase === "transferring"
            ? copy.transfer
            : !onward
              ? copy.ride
              : needsTrainSectionCheck(onward)
                ? copy.section
                : copy.stay;
    instruction = `${phase} ${destination}`.trim();
    const captures = s.payload.startPackage.captures;
    const capture = captures.find((c) => c.legIndex === tick.currentLegIndex);
    const stops = capture && Array.isArray(capture.stops) ? capture.stops : [];
    const cursor = index(record(s.payload.progress).stopCursor ?? tick.stopCursor);
    if (stops.length && cursor >= 0 && cursor < stops.length)
      // The cursor names the next stop, which is still one of the remaining stops.
      detail = `${stops.length - cursor} ${copy.stops}`;
    if (
      tick.phase === "walking" &&
      tick.currentLegIndex === legs.length - 1 &&
      !tripArrival({ legs, endTime: String(itinerary.endTime ?? "") }, captures, tick)
    )
      eventAtMs = null;
    // A canceled ride or skipped boarding stop also invalidates the walk to it.
    const rideIndex = tick.phase === "walking" ? tick.currentLegIndex + 1 : tick.currentLegIndex;
    const ride = legs[rideIndex];
    if (isTransitRide(ride) && tick.phase !== "arrived") {
      const skipped = skippedRideStop(
        { legs },
        rideIndex,
        captures,
        tick.phase === "riding" ? "riding" : "waiting-to-board",
      );
      if (ride.cancelled || skipped) {
        instruction = skipped ? `${copy.skipped}: ${surfaceText(skipped.stop)}` : copy.cancelled;
        eventAtMs = null;
        detail = "";
      }
    }
    if (s.payload.confidence === "stale") status = "stale";
    if (s.payload.refresh.updateRequired) detail = copy.liveUpdate;
    else if (shareUpdate) detail = shareUpdate;
    compactText = line || copy.transit;
  }
  if (status === "stale") {
    instruction = copy.stale;
    detail = "";
    compactText = copy.gpsCompact;
  }
  if (status === "waiting") {
    instruction = copy.waiting;
    detail = "";
  }
  if (s.status === "arrived") {
    status = "arrived";
    instruction = copy.arrived;
    detail = "";
    compactText = "✓";
  }
  if (status !== "active") eventAtMs = null;
  const staleAtMs = Math.min(s.expiresAtMs, freshnessAt + SURFACE_FRESH_MS, eventAtMs ?? Infinity);
  return {
    version: 1,
    sessionId: s.sessionId,
    revision: s.revision,
    kind: s.kind,
    status,
    title: surfaceText(title),
    instruction: surfaceText(instruction),
    detail: surfaceText(detail),
    compactText: surfaceText(compactText),
    eventAtMs,
    observedAtMs: observed,
    staleAtMs,
    expiresAtMs: s.expiresAtMs,
    locale: s.locale,
  };
}
