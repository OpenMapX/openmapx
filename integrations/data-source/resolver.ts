/**
 * Builds a `PlaceResolver` for a data-source provider. When a client hits
 * `/api/places/<provider-id>:<item-id>` we look up the nearest OSM
 * element matching the provider's `osmFilters` (via Overpass) so the
 * Place panel can enrich with OSM-derived knowledge (wikidata, photos,
 * reviews). Falls back to a reverse-geocode for address-only details
 * when the provider has no OSM equivalent.
 *
 * Free-floating shared-mobility vehicles are explicitly excluded from the
 * Overpass snap: a scooter sitting on the sidewalk would otherwise inherit
 * the website / opening hours / wheelchair tags of the nearest matching
 * OSM POI. Shared-mobility results tag these items with a `v:` id prefix;
 * stations use `s:`.
 */

import { createPlace, type Place } from "@openmapx/core";
import type { MobilityDataSourceProvider, OsmIdentity } from "@openmapx/integration-framework";
import { VEHICLE_ID_PREFIX } from "@openmapx/integration-framework/shared-mobility";
import {
  lookupAddressByCoords,
  lookupByOsmFilters,
} from "@openmapx/integration-geocoding/place-lookup";
import { OPENSTREETMAP_ATTRIBUTION } from "@openmapx/mobility-core/attribution";
import { snapshotContributors } from "@openmapx/mobility-core/contributors";
import type { PlaceResolver } from "@openmapx/place-ids";

async function fetchIdentity(
  provider: MobilityDataSourceProvider,
  itemId: string,
): Promise<OsmIdentity | undefined> {
  try {
    const detail = await provider.getDetail(itemId);
    return detail.data?.identity;
  } catch {
    return undefined;
  }
}

export function createDataSourceResolver(
  provider: MobilityDataSourceProvider,
): PlaceResolver<Place> {
  const filters = provider.meta.osmFilters;
  if (!filters) return createAddressOnlyResolver(provider);
  return placeResolver(provider.id, async (value, lat, lng, needAddress, lang) => {
    // Match identity locally, after fetching nearby OSM candidates.
    const identity = await fetchIdentity(provider, value);
    return lookupByOsmFilters(
      lat,
      lng,
      filters,
      `${provider.id}:${value}`,
      identity,
      needAddress,
      lang,
    );
  });
}

/** Providers without OSM matching never send an Overpass query. */
export function createAddressOnlyResolver(
  provider: MobilityDataSourceProvider,
): PlaceResolver<Place> {
  return placeResolver(provider.id);
}

function placeResolver(
  scheme: string,
  match?: (
    value: string,
    lat: number,
    lng: number,
    needAddress: boolean,
    lang?: string,
  ) => Promise<Place | null>,
): PlaceResolver<Place> {
  return async (value, ctx) => {
    // Resolver needs coordinates to run — the client always has them on
    // hand (the marker it clicked came with lat/lng in its feature props).
    const { lat, lng, hasAddress, lang } = ctx;
    if (lat === undefined || lng === undefined) return null;

    const isVehicle = value.startsWith(VEHICLE_ID_PREFIX);

    let place = match && !isVehicle ? await match(value, lat, lng, !hasAddress, lang) : null;

    // Skip the reverse-geocode fallback when the caller already has an
    // address — data-source items supply their own, and the client merge
    // keeps those over any OSM-derived address anyway. Avoids a Nominatim
    // call on every cold fetch. Vehicles are the
    // exception: their preview `address` is the marker label ("Dott
    // E-Scooter"), not a real street address, so always pull one.
    if (!place && (isVehicle || !hasAddress)) {
      const addrOnly = await lookupAddressByCoords(lat, lng, lang);
      if (addrOnly) {
        place = createPlace({
          primaryScheme: scheme,
          ids: { [scheme]: value },
          name: "",
          contributors: snapshotContributors([OPENSTREETMAP_ATTRIBUTION]),
          address: addrOnly.address,
          addressEvidence: addrOnly.addressEvidence,
          city: addrOnly.city,
          countryCode: addrOnly.countryCode,
          coordinates: [lng, lat],
        });
      }
    }

    // When Overpass returned nothing but the caller already has an address,
    // return a minimal placeholder so the route still runs enrichment
    // (photos, knowledge, review-links) and responds 200 instead of 404.
    // `address: ""` is just a required-field filler — the client merge
    // substitutes the data-source's own address.
    if (!place && hasAddress) {
      place = createPlace({
        primaryScheme: scheme,
        ids: { [scheme]: value },
        name: "",
        address: "",
        coordinates: [lng, lat],
      });
    }

    return place;
  };
}
