import { timeZoneAt } from "./timeZoneAt";
import { tzOffsetMinutes } from "./timezone";

/**
 * The zone of a place: the one its source states, if the platform knows it,
 * else the one at its coordinates, which near a border can be the neighbour's.
 */
export function placeTimeZone(lat: number, lng: number, stated?: string): string | null {
  return stated && tzOffsetMinutes(new Date(), stated) !== null ? stated : timeZoneAt(lat, lng);
}
