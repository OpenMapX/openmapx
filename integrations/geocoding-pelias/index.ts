import type { GeocodingProvider, IntegrationContext } from "@openmapx/integration-framework";
import { peliasService, setPeliasUrl } from "./provider.js";

export function setup(ctx: IntegrationContext): void {
  let managed = false;
  ctx.onActivate(() => {
    const endpoint = ctx.resolvePlatformEndpoint("pelias");
    managed = endpoint?.source === "service";
    setPeliasUrl(endpoint?.url);
  });

  const reverseInExtract: GeocodingProvider["reverseGeocode"] = (lat, lng, lang) =>
    peliasService.reverseGeocode(lat, lng, lang, true);
  const provider = {
    ...peliasService,
    get reverseGeocodeInExtract() {
      return managed ? reverseInExtract : undefined;
    },
  };
  ctx.registerGeocodingProvider(provider);
}
