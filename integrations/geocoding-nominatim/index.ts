import type { GeocodingProvider, IntegrationContext } from "@openmapx/integration-framework";
import { nominatimService, setNominatimUrl } from "./provider.js";

export function setup(ctx: IntegrationContext): void {
  let managed = false;
  ctx.onActivate(() => {
    const endpoint = ctx.resolvePlatformEndpoint("nominatim");
    managed = endpoint?.source === "service";
    setNominatimUrl(endpoint?.url);
  });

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
