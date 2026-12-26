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
import type { SharedMobilityInventory } from "@openmapx/mobility-core/shared-mobility-orchestrator";

const NEXTBIKE_URL = "https://maps.nextbike.net/maps/nextbike-live.json";
const FETCH_TIMEOUT_MS = 10_000;
// The global feed was 28.6 MB in August 2026. Keep this bulk-only ceiling
// separate from the ordinary 8 MiB API limit and leave bounded growth room.
const MAX_RESPONSE_BYTES = 40 * 1024 * 1024;
const CACHE_KEY = "shared-mobility:nextbike:places-v2";

/** A bike sharing system. The feed calls it a country and lists it once per domain. */
interface NextbikeSystem {
  domain: string;
  name: string;
  cities: { uid: number; places: NextbikePlace[] }[];
}

/** A station, or with `bike` a single bike parked outside of one. */
interface NextbikePlace {
  uid: number;
  name: string;
  lat: number;
  lng: number;
  bike: boolean;
  bikes_available_to_rent: number;
  bike_racks: number;
  free_racks: number;
  /** 1 while bikes can be rented and returned here. */
  active_place: number;
  bike_list: { pedelec_battery: number | null }[];
}

/**
 * What a search needs of the feed. The full answer, about 25 MB, is mostly the
 * description of every single bike and too large to parse for each viewport.
 */
interface NextbikePlaces extends ContributingRecord {
  cities: {
    uid: number;
    systemId: string;
    operator: string;
    stations: (Pick<NextbikePlace, "uid" | "name" | "lat" | "lng"> & {
      bikes: number;
      racks: number;
      freeRacks: number;
      active: boolean;
    })[];
    bikes: (Pick<NextbikePlace, "uid" | "lat" | "lng"> & { battery?: number })[];
  }[];
}

function placesOf(systems: NextbikeSystem[]): NextbikePlaces {
  return {
    cities: systems.flatMap(({ domain, name, cities }) =>
      cities.map(({ uid: cityUid, places }) => ({
        uid: cityUid,
        // The system ID of nextbike's own GBFS feeds, whose station IDs are the same.
        systemId: `nextbike_${domain}`,
        operator: name,
        stations: places
          .filter((place) => !place.bike)
          .map((place) => ({
            uid: place.uid,
            name: place.name,
            lat: place.lat,
            lng: place.lng,
            bikes: place.bikes_available_to_rent,
            racks: place.bike_racks,
            freeRacks: place.free_racks,
            active: place.active_place === 1,
          })),
        bikes: places
          .filter((place) => place.bike && place.bikes_available_to_rent > 0)
          .map(({ uid, lat, lng, bike_list }) => {
            // Bikes without a motor report a battery of 0.
            const battery = bike_list[0]?.pedelec_battery;
            return { uid, lat, lng, ...(battery ? { battery } : {}) };
          }),
      })),
    ),
  };
}

/** The links nextbike publishes in its GBFS feeds. They open the place in the app. */
function rentalUris(uid: number) {
  const app = `https://app.nextbike.net/station?id=${uid}`;
  return { web: `https://nxtb.it/p/${uid}`, android: app, ios: app };
}

/**
 * Fetch the global Nextbike dataset and extract the stations and single bikes within the bbox.
 */
export async function searchNextbike(
  bbox: BoundingBox,
  cache: CacheClient,
  contributors?: readonly Attribution[],
): Promise<SharedMobilityInventory> {
  const feed = await withCache<NextbikePlaces>(
    cache,
    CACHE_KEY,
    TTL.sharedMobility.stations,
    async () => {
      const { countries } = await fetchJson<{ countries: NextbikeSystem[] }>(NEXTBIKE_URL, {
        timeoutMs: FETCH_TIMEOUT_MS,
        maxBytes: MAX_RESPONSE_BYTES,
        errorMessage: ({ status }) => `Nextbike API error: ${status}`,
      });
      const places = placesOf(countries);
      return contributors === undefined ? places : withContributors(places, contributors);
    },
  );
  const credit = feed.contributors && snapshotContributors(feed.contributors);

  const inventory: SharedMobilityInventory = { stations: [], vehicles: [] };
  for (const { uid: cityUid, systemId, operator, stations, bikes } of feed.cities) {
    const describe = ({ uid, lat, lng }: { uid: number; lat: number; lng: number }) => ({
      id: `nextbike/${cityUid}/${uid}`,
      systemId,
      nativeId: String(uid),
      coordinates: [lng, lat] satisfies LngLat,
      operator,
      rentalUris: rentalUris(uid),
      sources: [`nextbike/${cityUid}`],
      ...(credit ? { contributors: snapshotContributors(credit) } : {}),
    });
    for (const station of stations) {
      if (!bboxContains(bbox, station.lat, station.lng)) continue;
      inventory.stations.push({
        ...describe(station),
        name: station.name,
        availableVehicles: station.bikes,
        emptySlots: station.freeRacks > 0 ? station.freeRacks : undefined,
        capacity: station.racks > 0 ? station.racks : undefined,
        vehicleTypes: ["bicycle"],
        isActive: station.active,
      });
    }
    for (const bike of bikes) {
      if (!bboxContains(bbox, bike.lat, bike.lng)) continue;
      inventory.vehicles.push({
        ...describe(bike),
        formFactor: "bicycle",
        ...(bike.battery ? { propulsion: "electric_assist", batteryLevel: bike.battery } : {}),
        isReserved: false,
        isDisabled: false,
      });
    }
  }
  return inventory;
}
