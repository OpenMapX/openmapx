import { platformChanged } from "@openmapx/mobility-core/platform";
import type { TripItinerary, TripLeg } from "@openmapx/mobility-core/transit";
import { needsTrainSectionCheck } from "./interline";
import type { TransitLegCapture } from "./mobileProtocol";
import { changedFromPlatform, skippedRideStop, type TransitTransfer } from "./transitConnection";
import { selectLegPlatform } from "./transitStops";

/**
 * What a rider is told at the two moments that need them to act: boarding once
 * a ride is the current leg, and getting off once its last stop is near. Where the
 * vehicle continues as another line, the second tells them how to stay aboard.
 *
 * A rider's own confirmation of either is not such a moment, so both shells stay
 * silent on the taps.
 */
export type TransitPrompt =
  | { kind: "board"; line: string; destination: string; platform?: string }
  | { kind: "skipped"; line: string; stop: string; event: "departure" | "arrival" }
  | { kind: "alight"; stop: string }
  | { kind: "transfer"; stop: string; line: string }
  | { kind: "stay"; stop: string; line: string; checkSection?: boolean };

function lineName(leg: TripLeg): string | undefined {
  return leg.route?.shortName || leg.route?.longName;
}

/**
 * The boarding prompt, or a warning when the rider cannot get on or off as planned.
 * Once aboard only the alighting stop matters, even when the line changes on the way.
 *
 * Stops captured with the trip can still lag behind it. The prompt names no platform that
 * contradicts a move the trip reports.
 */
export function transitRidePrompt(
  itinerary: TripItinerary,
  legIndex: number,
  captures: readonly TransitLegCapture[],
  phase: "waiting-to-board" | "riding" = "waiting-to-board",
): Extract<TransitPrompt, { kind: "board" | "skipped" }> | null {
  const leg = itinerary.legs[legIndex];
  if (!leg || leg.mode === "walking" || leg.cancelled) return null;
  const skipped = skippedRideStop(itinerary, legIndex, captures, phase);
  if (skipped) {
    const { line, stop, event } = skipped;
    return { kind: "skipped", line, stop, event };
  }
  const line = lineName(leg);
  const destination = leg.headsign || leg.to.name;
  if (phase === "riding" || !line || !destination) return null;
  const platform = selectLegPlatform(itinerary, leg, legIndex, captures, "departure").code;
  const contradicted =
    !!changedFromPlatform(leg.from) && platformChanged(leg.from.platformCode, platform);
  return {
    kind: "board",
    line,
    destination,
    ...(platform && !contradicted ? { platform } : {}),
  };
}

/**
 * The prompt near the last stop of a ride, naming the next line when the rider
 * changes or when the vehicle itself continues as that line.
 */
export function transitAlightPrompt(
  leg: TripLeg,
  transfer: TransitTransfer | null | undefined,
  continuesAs: TripLeg | null | undefined,
): Exclude<TransitPrompt, { kind: "board" | "skipped" }> | null {
  const stop = leg.to.name;
  if (!stop || leg.cancelled) return null;
  if (continuesAs) {
    const onward = lineName(continuesAs);
    if (!onward) return null;
    const checkSection = needsTrainSectionCheck(continuesAs);
    return { kind: "stay", stop, line: onward, ...(checkSection && { checkSection }) };
  }
  const line = transfer && !transfer.nextLeg.cancelled ? lineName(transfer.nextLeg) : undefined;
  return line ? { kind: "transfer", stop, line } : { kind: "alight", stop };
}
