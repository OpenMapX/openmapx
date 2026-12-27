import {
  type ApiClient,
  type ApiRequestOptions,
  fetchVehicleJourney,
  journeyStopsWithContributors,
} from "@openmapx/core/navigation/api";
import { isUpdateRequired } from "../apiErrors";

export type JourneyCaptures = Record<string, readonly unknown[] | undefined>;

/** The stops of each ride, all asked for at once, so the caller bounds how many. */
export async function fetchJourneyCaptures(
  tripIds: readonly string[],
  client: ApiClient,
  options: ApiRequestOptions,
): Promise<JourneyCaptures> {
  const journeys = tripIds.map(async (tripId) => {
    try {
      const envelope = await fetchVehicleJourney({ tripId }, client, options);
      // Keep the last known stops instead of overwriting them with incomplete or old data.
      if (envelope?.freshness?.isStale || envelope?.freshness?.isPartial)
        return [tripId, undefined] as const;
      const stops = journeyStopsWithContributors(envelope?.data);
      return [tripId, Array.isArray(stops) ? stops : undefined] as const;
    } catch (error) {
      // A refused protocol is the caller's to report, not a missing journey.
      if (isUpdateRequired(error)) throw error;
      return [tripId, undefined] as const;
    }
  });
  return Object.fromEntries(await Promise.all(journeys));
}
