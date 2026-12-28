import { countryCodeOf } from "../navigation/routeCountries";
import type { LngLat } from "../types/geometry";
import { type ApiClient, type ApiRequestOptions, apiClient } from "./client";
import { API_ENDPOINTS } from "./endpoints";

/**
 * The lowercase ISO 3166-1 alpha-2 code of the country at a position, from the
 * geocoding integration's country-level reverse lookup; null where it has none.
 */
export async function fetchCountry(
  [lng, lat]: LngLat,
  client: ApiClient = apiClient,
  options?: ApiRequestOptions,
): Promise<string | null> {
  const { countryCode } = await client.get<{ countryCode?: string | null }>(
    API_ENDPOINTS.geocodeCountry,
    { lat: String(lat), lng: String(lng) },
    options,
  );
  return countryCodeOf(countryCode);
}
