import { type LngLat, timeZoneAt, tzOffsetLabel } from "@openmapx/core";
import { useMemo } from "react";

export interface TripTimeZones {
  originTimeZone: string | null;
  destinationTimeZone: string | null;
}

/** Both times use their own stop's clock, even when the stops share a zone. */
export function useTripTimeZones(origin: LngLat | null, destination: LngLat | null): TripTimeZones {
  return useMemo(
    () => ({
      originTimeZone: origin && timeZoneAt(origin[1], origin[0]),
      destinationTimeZone: destination && timeZoneAt(destination[1], destination[0]),
    }),
    [origin, destination],
  );
}

/** Compare clocks at arrival. Seasonal offsets can differ from today's. */
export function arrivalClock(
  endTime: string,
  { originTimeZone, destinationTimeZone }: TripTimeZones,
) {
  const end = new Date(endTime);
  const offset = destinationTimeZone && tzOffsetLabel(end, destinationTimeZone);
  // Intl throws for stale zone IDs. Fall back to the viewer's clock in that case.
  if (!destinationTimeZone || !offset) return { options: undefined, label: null };
  const sameClock =
    originTimeZone === destinationTimeZone ||
    (originTimeZone && tzOffsetLabel(end, originTimeZone) === offset);
  return { options: { timeZone: destinationTimeZone }, label: sameClock ? null : offset };
}
