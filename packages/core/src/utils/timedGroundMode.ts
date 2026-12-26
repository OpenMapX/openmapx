import type { TravelMode } from "../types/routing";

/**
 * Whether a mode's route depends on the departure or arrival time: driving and
 * motorcycle do, the other ground modes take the same way at any hour.
 */
export function isTimedGroundMode(mode: TravelMode): boolean {
  return mode === "driving" || mode === "motorcycle";
}
