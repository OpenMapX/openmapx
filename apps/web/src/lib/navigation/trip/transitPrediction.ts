import { capturedLegTime, type TransitLegCapture } from "@openmapx/core/navigation";
import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { legTransitTime, type TransitTimeEvent } from "@/lib/transitTime";

/** A stop-only refresh can update the clocks after the itinerary stops refreshing. */
export function capturedPrediction(
  itinerary: TripItinerary,
  captures: readonly TransitLegCapture[],
  index: number,
  event: TransitTimeEvent,
) {
  const leg = itinerary.legs[index];
  if (!leg?.tripId || !(event === "departure" ? leg.from : leg.to)?.stopId) return null;
  const timing = capturedLegTime(itinerary, captures, index, event);
  if (timing?.predictedMs == null) return null;
  return {
    ms: timing.predictedMs,
    time: {
      expectedAt: new Date(timing.predictedMs).toISOString(),
      scheduledAt:
        timing.scheduledMs === null
          ? legTransitTime(leg, event).scheduledAt
          : new Date(timing.scheduledMs).toISOString(),
    },
    fields: timing.fields,
    stop: timing.stop,
  };
}
