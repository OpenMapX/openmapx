import type { TripItinerary } from "@openmapx/mobility-core/transit";
import type { TransitLegCapture } from "./mobileProtocol";
import { expectedArrivalMs } from "./transitArrival";
import { alightLegIndex, skippedRideStop } from "./transitConnection";
import type { TransitProgress } from "./transitProgress";

export function transitAlternativeOrigin(
  progress: TransitProgress | null,
  itinerary: TripItinerary,
  nowMs: number,
  captures: readonly TransitLegCapture[] = [],
): { origin: [number, number]; time: string; preview: boolean; name?: string } | null {
  if (progress?.phase === "riding") {
    if (skippedRideStop(itinerary, progress.currentLegIndex, captures, "riding")) return null;
    const index = alightLegIndex(itinerary.legs, progress.currentLegIndex);
    const leg = itinerary.legs[index];
    if (!leg || !Number.isFinite(leg.to.lng) || !Number.isFinite(leg.to.lat)) return null;
    const expected = expectedArrivalMs(itinerary, captures, index);
    return {
      origin: [leg.to.lng, leg.to.lat],
      time: new Date(Math.max(nowMs, expected ?? nowMs)).toISOString(),
      preview: true,
      name: leg.to.name,
    };
  }
  if (
    !progress?.position ||
    !progress.positionTimestampMs ||
    nowMs - progress.positionTimestampMs > 30000 ||
    progress.positionTimestampMs > nowMs + 5000
  )
    return null;
  return { origin: progress.position, time: new Date(nowMs).toISOString(), preview: false };
}
