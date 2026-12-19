import {
  type GeocodingProvider,
  type IntegrationContext,
  isGeorsActive,
} from "@openmapx/integration-framework";
import { createNominatimService } from "./provider.js";

export function setup(ctx: IntegrationContext): void {
  const endpoint = () => ctx.resolvePlatformEndpoint("nominatim");
  const nominatimService = createNominatimService(ctx.http, () => {
    const current = endpoint();
    if (!current) throw new Error("Geocoding endpoint unavailable");
    return current.url;
  });

  const reverseInExtract: GeocodingProvider["reverseGeocode"] = (lat, lng, lang) =>
    nominatimService.reverseGeocode(lat, lng, lang, true);
  const provider = {
    ...nominatimService,
    get reverseGeocodeInExtract() {
      // The serving pair can lag the data-manager extract.
      return !isGeorsActive() && endpoint()?.source === "service" ? reverseInExtract : undefined;
    },
  };
  ctx.registerGeocodingProvider(provider);
}
