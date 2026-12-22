import z from "zod/v4";
import { countSchema } from "./common";
export const datasetTypeSchema = z.enum([
  "osm-pbf",
  "osm-pbf-bz2",
  "osrm-graph",
  "otp-graph",
  "motis-data",
  "motis-staging-data",
  "motis-feed-proxy-config",
  "gtfs",
  "tile-mbtiles",
  "tile-fonts",
  "pelias-placeholder-data",
  "pelias-whosonfirst-data",
]);
const boundaryRing = z
  .array(z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]))
  .min(4)
  .max(1_000_000);
export const datasetMetadataSchema = z.strictObject({
  type: datasetTypeSchema,
  id: z.string().min(1),
  region: z.string().optional(),
  url: z.string().optional(),
  sizeBytes: countSchema,
  downloadedAt: z.string().min(1),
  sha256: z.string().optional(),
  md5: z.string().optional(),
  path: z.string().min(1),
  /** An OSM PBF's replication timestamp: the time its data is current to. */
  osmTimestamp: z.string().optional(),
  /** The diff feed an OSM PBF's header names as continuing it. */
  osmReplicationUrl: z.string().optional(),
  /**
   * The boundary of an OSM extract's region, from Geofabrik's `.poly`: closed
   * rings of `[lon, lat]`. Exclusion rings cut holes into every outer ring.
   */
  osmBoundary: z
    .strictObject({
      outer: z.array(boundaryRing).min(1).max(10_000),
      exclusions: z.array(boundaryRing).max(10_000),
    })
    .optional(),
});
/**
 * A dataset as data-manager lists it. `current` marks the `osm-pbf` record of
 * the one PBF in the OSM data directory, by file name and size; it is worked
 * out when the list is read and never stored.
 */
export const listedDatasetSchema = datasetMetadataSchema.extend({
  current: z.boolean().optional(),
  /** The PBF matched in the active MOTIS slot, independently of osm/. */
  motisCurrent: z.boolean().optional(),
});
/** Structural evidence only. A serving observation never travels with a build. */
export const coverageBuildSchema = z.strictObject({
  serviceId: z.enum(["valhalla", "tileserver", "osrm"]),
  artifactDigest: z.string().regex(/^[0-9a-f]{64}$/),
  boundaryDigest: z.string().regex(/^[0-9a-f]{64}$/),
  polygons: z.array(datasetMetadataSchema.shape.osmBoundary.unwrap()).min(1).max(256),
});
export const datasetsSchema = z.strictObject({
  datasets: z.array(listedDatasetSchema),
  coverageBuilds: z.array(coverageBuildSchema).max(3).optional(),
});
export const reloadDatasetsSchema = z.strictObject({ ok: z.literal(true), datasets: countSchema });
const linkIdentity = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
export const hardlinkEntrySchema = z.strictObject({
  source: z.string().min(1).max(1024),
  target: z.string().min(1).max(1024),
  consumerService: linkIdentity,
  dataType: linkIdentity,
  instance: linkIdentity.optional(),
  targetFilename: linkIdentity.optional(),
});
/**
 * A generation's hardlink plan, named by that generation's revision. The
 * operation key names the application: a repeated request with the same key
 * and body observes the first one instead of linking again. `leaseId` names the
 * lease the sending host CLI operation holds. Data Manager then takes
 * no lease of its own.
 */
export const linkRequestSchema = z.strictObject({
  operationKey: z.string().regex(/^opk1_[A-Za-z0-9_-]{16,64}$/),
  requestedDeadlineAt: z.number().int().nonnegative().safe(),
  revisionId: z.string().regex(/^cfg1_[A-Za-z0-9_-]{43}$/),
  plan: z.array(hardlinkEntrySchema).max(2000),
  prune: z.boolean().optional(),
  expectedSources: z
    .strictObject({
      osm: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
      fonts: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
    })
    .optional(),
  refreshTypes: z
    .array(
      z.enum([
        "osm-pbf",
        "tile-fonts",
        "osrm-graph",
        "otp-graph",
        "tile-mbtiles",
        "pelias-whosonfirst-data",
        "pelias-placeholder-data",
      ]),
    )
    .min(1)
    .max(7)
    .optional(),
  leaseId: z.uuid().optional(),
});
export const linkResultSchema = z.strictObject({
  ok: z.literal(true),
  linked: countSchema,
  skipped: countSchema,
  pruned: countSchema,
});
const phase = z.enum([
  "database-schema",
  "offline-storage",
  "job-reconciliation",
  "cron-schedulers",
  "complete",
]);
export const readyStatusSchema = z.strictObject({
  ok: z.literal(true),
  status: z.literal("ready"),
  phase,
  uptime: countSchema,
  dataDir: z.string(),
});
export const unreadyStatusSchema = z.strictObject({
  ok: z.literal(false),
  status: z.enum(["starting", "failed"]),
  phase,
  uptime: countSchema,
  dataDir: z.string(),
});
export type DatasetType = z.infer<typeof datasetTypeSchema>;
export type DatasetMetadata = z.infer<typeof datasetMetadataSchema>;
export type ListedDataset = z.infer<typeof listedDatasetSchema>;
export type HardlinkEntry = z.infer<typeof hardlinkEntrySchema>;
export type DataManagerStatus =
  | z.infer<typeof readyStatusSchema>
  | z.infer<typeof unreadyStatusSchema>;
