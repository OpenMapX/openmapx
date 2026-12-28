import {
  type ApiClient,
  type ApiRequestOptions,
  fetchVehicleJourney,
  type JourneyOccupancy,
  journeyOccupancy,
  journeyStopsWithContributors,
} from "@openmapx/core/navigation/api";
import { isUpdateRequired } from "../apiErrors";

export interface JourneyCaptures {
  journeys: Record<string, readonly unknown[] | undefined>;
  occupancyByTrip?: ReadonlyMap<string, JourneyOccupancy>;
}

/** The stops of each ride, all asked for at once, so the caller bounds how many. */
export async function fetchJourneyCaptures(
  tripIds: readonly string[],
  client: ApiClient,
  options: ApiRequestOptions,
): Promise<JourneyCaptures> {
  const occupancyByTrip = new Map<string, JourneyOccupancy>();
  const journeys = tripIds.map(async (tripId) => {
    try {
      const envelope = await fetchVehicleJourney({ tripId }, client, options);
      // Keep the last known stops instead of overwriting them with incomplete or old data.
      if (
        envelope?.freshness?.isStale ||
        envelope?.freshness?.isPartial ||
        (envelope?.data?.id !== undefined && envelope.data.id !== tripId)
      )
        return [tripId, undefined] as const;
      const occupancy = journeyOccupancy(tripId, envelope);
      if (occupancy) occupancyByTrip.set(tripId, occupancy);
      const stops = journeyStopsWithContributors(envelope?.data);
      return [tripId, Array.isArray(stops) ? stops : undefined] as const;
    } catch (error) {
      // A refused protocol is the caller's to report, not a missing journey.
      if (isUpdateRequired(error)) throw error;
      return [tripId, undefined] as const;
    }
  });
  return { journeys: Object.fromEntries(await Promise.all(journeys)), occupancyByTrip };
}
