import { z } from "zod";
import type { CoveragePolygon } from "../coverage/regions";
import { supportedBoundary } from "../services/active-coverage";
import { datasetMetadataSchema } from "../services/data-manager/contracts/datasets";

export const hostedBasemapProviderSchema = z.enum(["auto", "openfreemap", "maptiler"]);
export type HostedBasemapProvider = z.infer<typeof hostedBasemapProviderSchema>;

const unavailable = z
  .object({
    available: z.literal(false),
    reason: z.enum(["unconfigured", "unqualified", "local-only", "policy-unavailable"]),
  })
  .strict();

const longitude = z.number().min(-180).max(180);
const latitude = z.number().min(-90).max(90);
export const imageryDatasetSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    credit: z
      .string()
      .trim()
      .min(1)
      .max(160)
      .regex(/^[^<>\p{Cc}]+$/u),
    bounds: z
      .tuple([longitude, latitude, longitude, latitude])
      .refine(([west, south, east, north]) => west < east && south < north),
    tileSize: z.union([z.literal(256), z.literal(512)]),
    maxZoom: z.number().int().min(0).max(22),
  })
  .strict();

const imagerySchema = z.discriminatedUnion("available", [
  unavailable,
  imageryDatasetSchema.extend({
    available: z.literal(true),
    endpoint: z.enum(["operator", "maptiler"]),
    revision: z.string().regex(/^[0-9a-f]{24}$/),
  }),
]);

/** Public bootstrap contract: credentials and internal service URLs never cross this boundary. */
export const mapConfigSchema = z
  .object({
    hostedBasemapProvider: hostedBasemapProviderSchema,
    onlineVectors: z.boolean(),
    localQueriesOnly: z.boolean(),
    imagery: imagerySchema,
    terrain: unavailable,
    contours: unavailable,
    selfHostedTilesUrl: z.enum(["", "/tiles/data/openmapx.json", "/tiles/data/world.json"]),
    /** Bound to the running regional archive and current hosted selection. */
    fallbackRevision: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    fallbackExpiresAt: z.number().int().positive().safe().optional(),
    fallbackCoverage: z
      .array(datasetMetadataSchema.shape.osmBoundary.unwrap().refine(supportedBoundary))
      .min(1)
      .transform((polygons): readonly CoveragePolygon[] => polygons)
      .optional(),
    selfHostedGlyphsUrl: z.enum(["", "/tiles"]),
    /** The 3D view's street detail TileJSON; empty when the tileserver does not serve it. */
    streetDetailTilesUrl: z.enum(["", "/tiles/data/street_detail.json"]),
  })
  .strict()
  .refine((config) =>
    config.fallbackCoverage
      ? !!config.fallbackRevision &&
        !!config.fallbackExpiresAt &&
        config.selfHostedTilesUrl === "/tiles/data/openmapx.json" &&
        config.onlineVectors &&
        !config.localQueriesOnly &&
        config.hostedBasemapProvider === "openfreemap"
      : !config.fallbackRevision && !config.fallbackExpiresAt,
  );
export type MapConfig = z.infer<typeof mapConfigSchema>;
