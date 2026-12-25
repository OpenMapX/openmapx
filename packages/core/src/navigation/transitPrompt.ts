import type { TripLeg } from "@openmapx/mobility-core/transit";
import type { TransitLegCapture } from "./mobileProtocol";
import type { TransitTransfer } from "./transitConnection";
import { selectLegPlatform } from "./transitStops";

/**
 * What a rider is told at the two moments that need them to act: boarding once
 * a ride is the current leg, and getting off once its last stop is near.
 *
 * A rider's own confirmation of either is not such a moment, so both shells stay
 * silent on the taps.
 */
export type TransitPrompt =
  | { kind: "board"; line: string; destination: string; platform?: string }
  | { kind: "alight"; stop: string }
  | { kind: "transfer"; stop: string; line: string };

function lineName(leg: TripLeg): string | undefined {
  return leg.route?.shortName || leg.route?.longName;
}

/** The prompt while waiting for a ride; null for a walk, a cancelled ride or a missing name. */
export function transitBoardPrompt(
  leg: TripLeg,
  legIndex: number,
  captures: readonly TransitLegCapture[],
): Extract<TransitPrompt, { kind: "board" }> | null {
  if (leg.mode === "walking" || leg.cancelled) return null;
  const line = lineName(leg);
  const destination = leg.headsign || leg.to.name;
  if (!line || !destination) return null;
  const platform = selectLegPlatform(leg, legIndex, captures, "departure").code;
  return { kind: "board", line, destination, ...(platform ? { platform } : {}) };
}

/** The prompt near the last stop of a ride, naming the next line when the rider changes. */
export function transitAlightPrompt(
  leg: TripLeg,
  transfer: TransitTransfer | null | undefined,
): Exclude<TransitPrompt, { kind: "board" }> | null {
  const stop = leg.to.name;
  if (!stop || leg.cancelled) return null;
  const line = transfer && !transfer.nextLeg.cancelled ? lineName(transfer.nextLeg) : undefined;
  return line ? { kind: "transfer", stop, line } : { kind: "alight", stop };
}
