import { z } from "zod";
import type { CoveragePolygon } from "../coverage/regions";
import { datasetMetadataSchema } from "../services/data-manager/contracts/datasets";

export const hostedBasemapProviderSchema = z.enum(["auto", "openfreemap", "maptiler"]);
export type HostedBasemapProvider = z.infer<typeof hostedBasemapProviderSchema>;

/** Public bootstrap contract: credentials and internal service URLs never cross this boundary. */
export const mapConfigSchema = z
  .object({
    hostedBasemapProvider: hostedBasemapProviderSchema,
    maptilerConfigured: z.boolean(),
    selfHostedTilesUrl: z.enum(["", "/tiles/data/openmapx.json", "/tiles/data/world.json"]),
    /** Present only for opted-in managed basemaps with a known extract. */
    fallbackCoverage: z
      .array(datasetMetadataSchema.shape.osmBoundary.unwrap())
      .min(1)
      .transform((polygons): readonly CoveragePolygon[] => polygons)
      .optional(),
    selfHostedGlyphsUrl: z.enum(["", "/tiles"]),
    /** The 3D view's street detail TileJSON; empty when the tileserver does not serve it. */
    streetDetailTilesUrl: z.enum(["", "/tiles/data/street_detail.json"]),
  })
  .strict();
export type MapConfig = z.infer<typeof mapConfigSchema>;
