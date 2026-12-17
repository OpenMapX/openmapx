import type { GeocodingProvider, IntegrationContext } from "@openmapx/integration-framework";
import { createNominatimService } from "./provider.js";

export function setup(ctx: IntegrationContext): void {
  const endpoint = ctx.resolvePlatformEndpoint("nominatim");
  const managed = endpoint?.source === "service";
  const nominatimService = createNominatimService(ctx.http, endpoint?.url);

  const reverseInExtract: GeocodingProvider["reverseGeocode"] = (lat, lng, lang) =>
    nominatimService.reverseGeocode(lat, lng, lang, true);
  const provider = {
    ...nominatimService,
    get reverseGeocodeInExtract() {
      return managed ? reverseInExtract : undefined;
    },
  };
  ctx.registerGeocodingProvider(provider);
}
