import type { GeocodingProvider, IntegrationContext } from "@openmapx/integration-framework";
import { createPeliasService } from "./provider.js";

export function setup(ctx: IntegrationContext): void {
  const endpoint = ctx.resolvePlatformEndpoint("pelias");
  const managed = endpoint?.source === "service";
  const peliasService = createPeliasService(ctx.http, endpoint?.url);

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
