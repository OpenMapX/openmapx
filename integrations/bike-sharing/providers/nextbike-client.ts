import type { Attribution } from "@openmapx/mobility-core/attribution";
import {
  type ContributingRecord,
  snapshotContributors,
  withContributors,
} from "@openmapx/mobility-core/contributors";
/**
 * Nextbike API client.
 * Covers 300+ cities across 30+ countries with a single open endpoint.
 * https://github.com/ubahnverleih/WoBike/blob/master/Nextbike.md
 */

import { type BoundingBox, bboxContains, fetchJson, type LngLat } from "@openmapx/core";
import { type CacheClient, TTL, withCache } from "@openmapx/mobility-core/cache";
import type { SharedMobilityStation } from "@openmapx/mobility-core/shared-mobility";

const NEXTBIKE_URL = "https://maps.nextbike.net/maps/nextbike-live.json";
const FETCH_TIMEOUT_MS = 10_000;
// The global feed was 28.6 MB in August 2026. Keep this bulk-only ceiling
// separate from the ordinary 8 MiB API limit and leave bounded growth room.
const MAX_RESPONSE_BYTES = 40 * 1024 * 1024;
const CACHE_KEY = "shared-mobility:nextbike:stations-v1";

interface NextbikeCountry {
  country_name: string;
  cities: NextbikeCity[];
}

interface NextbikeCity {
  uid: number;
  name: string;
  places: NextbikePlace[];
}

interface NextbikePlace {
  uid: number;
  name: string;
  lat: number;
  lng: number;
  bikes: number;
  bike_racks: number;
  free_racks: number;
}

/**
 * What a search needs of the feed. The full answer, about 25 MB, is mostly the
 * description of every single bike and too large to parse for each viewport.
 */
interface NextbikeStations extends ContributingRecord {
  cities: { uid: number; operator: string; places: NextbikePlace[] }[];
}

function stationsOf(countries: NextbikeCountry[]): NextbikeStations {
  return {
    cities: countries.flatMap((country) =>
      country.cities.map((city) => ({
        uid: city.uid,
        operator: city.name || country.country_name,
        places: city.places.map(({ uid, name, lat, lng, bikes, bike_racks, free_racks }) => ({
          uid,
          name,
          lat,
          lng,
          bikes,
          bike_racks,
          free_racks,
        })),
      })),
    ),
  };
}

/**
 * Fetch the global Nextbike dataset and extract stations within the bbox.
 */
export async function searchNextbike(
  bbox: BoundingBox,
  cache: CacheClient,
  contributors?: readonly Attribution[],
): Promise<SharedMobilityStation[]> {
  const feed = await withCache<NextbikeStations>(
    cache,
    CACHE_KEY,
    TTL.sharedMobility.stations,
    async () => {
      const { countries } = await fetchJson<{ countries: NextbikeCountry[] }>(NEXTBIKE_URL, {
        timeoutMs: FETCH_TIMEOUT_MS,
        maxBytes: MAX_RESPONSE_BYTES,
        errorMessage: ({ status }) => `Nextbike API error: ${status}`,
      });
      const stations = stationsOf(countries);
      return contributors === undefined ? stations : withContributors(stations, contributors);
    },
  );
  const credit = feed.contributors && snapshotContributors(feed.contributors);

  return feed.cities.flatMap((city) =>
    city.places
      .filter((place) => bboxContains(bbox, place.lat, place.lng))
      .map(
        (place): SharedMobilityStation => ({
          id: `nextbike/${city.uid}/${place.uid}`,
          name: place.name,
          coordinates: [place.lng, place.lat] as LngLat,
          availableVehicles: place.bikes,
          emptySlots: place.free_racks > 0 ? place.free_racks : undefined,
          capacity: place.bike_racks > 0 ? place.bike_racks : undefined,
          operator: city.operator,
          vehicleTypes: ["bicycle"],
          isActive: place.bikes > 0 || place.free_racks > 0,
          sources: [`nextbike/${city.uid}`],
          ...(credit ? { contributors: snapshotContributors(credit) } : {}),
        }),
      ),
  );
}
