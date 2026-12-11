import type { TravelMode } from "../types/routing";

/**
 * Whether a mode honours avoiding highways and tolls: the motorised modes,
 * which drive on them. Ferries can be avoided on foot or by bike too, so they
 * are not gated. Every request, route option and reroute reads this, so a
 * choice made in one place shapes every route of that mode alike.
 */
export function honoursRoadAvoidance(mode: TravelMode): boolean {
  return mode === "driving" || mode === "motorcycle";
}
