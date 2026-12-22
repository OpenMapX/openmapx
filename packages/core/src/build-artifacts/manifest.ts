import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { OPENSTREETMAP_ATTRIBUTION } from "@openmapx/mobility-core/attribution";
import { z } from "zod";
import { supportedBoundary } from "../services/active-coverage";
import { datasetMetadataSchema } from "../services/data-manager/contracts/datasets";
import { ServiceRegistry } from "../services/registry";
import { RELEASE_ID_PATTERN } from "../services/release-manifest";
import { serviceContainerImageReference } from "../services/types";
import { artifactFingerprint, safeArtifactPath } from "./artifact-path";
import { portableMotisRecipeSchema } from "./motis-portable";
export interface BuildArtifactSpec {
  dirs: string[];
  exclude: string[];
  consumers: string[];
}
export const BUILD_ARTIFACTS: Readonly<Record<string, BuildArtifactSpec>> = {
  tileserver: { dirs: ["tile-mbtiles"], exclude: [], consumers: ["tileserver"] },
  osrm: { dirs: ["osrm-graph"], exclude: ["osrm-graph/region.osm.pbf"], consumers: ["osrm"] },
  otp: { dirs: ["otp-graph"], exclude: ["*.pbf", "*.zip"], consumers: ["otp"] },
  pelias: {
    dirs: ["pelias"],
    exclude: ["pelias/openstreetmap/"],
    consumers: ["pelias", "pelias-pip", "pelias-placeholder", "elasticsearch"],
  },
};
export function buildArtifactSpec(serviceId: string): BuildArtifactSpec {
  const spec = Object.hasOwn(BUILD_ARTIFACTS, serviceId) ? BUILD_ARTIFACTS[serviceId] : undefined;
  if (!spec)
    throw Error(
      `Service "${serviceId}" has no exportable build artifact; database services require their supported backup workflow`,
    );
  return structuredClone(spec);
}
export const BUILD_RECORD_DIR = ".openmapx-builds";
export const BUNDLE_MANIFEST_PATH = ".openmapx-bundle/manifest.json";
export type BuildRecord = z.infer<typeof buildRecordSchema>;
export interface BundleFile {
  path: string;
  sizeBytes: number;
  sha256: string;
}
export type BundleManifest = BuildRecord & {
  dirs: string[];
  directories: string[];
  files: BundleFile[];
};
export type ImageMismatch = { service: string; bundle: string; local: string };
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const string = z.string().min(1).max(4096);
const size = z.number().int().nonnegative().safe();
const images = z.record(z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/), string);
const common = {
  service: z.string().refine((id) => Object.hasOwn(BUILD_ARTIFACTS, id)),
  builtAt: z.iso.datetime(),
  region: string.optional(),
  revision: string.optional(),
  release: string.optional(),
  sourcePbf: z.strictObject({ name: string, sizeBytes: size }).optional(),
  runtimeImages: images,
  toolImages: images,
};
const longitude = z.number().min(-180).max(180);
const latitude = z.number().min(-90).max(90);
const transferMetadata = z.object({
  sources: z
    .array(
      z.strictObject({
        id: string,
        licence: string,
        attribution: string,
        url: z.url(),
        dataTimestamp: z.iso.datetime(),
      }),
    )
    .min(1)
    .max(256),
  bbox: z
    .tuple([longitude, latitude, longitude, latitude])
    .refine(([west, south, east, north]) => west < east && south < north),
  formatVersion: string,
  requiredBytes: size.positive(),
  publisher: z.strictObject({ instance: z.uuid(), release: z.string().regex(RELEASE_ID_PATTERN) }),
});

/** The same data credit a locally built graph carries in the product. */
export function osmBuildSource(dataTimestamp: string) {
  const { sourceId, name, url, licensing } = OPENSTREETMAP_ATTRIBUTION;
  const licence = licensing?.bindings.find((binding) => binding.scope === "data")?.license;
  if (!url || licence?.kind !== "spdx") throw Error("Missing OpenStreetMap data credit");
  return { id: sourceId, licence: licence.expression, attribution: name, url, dataTimestamp };
}

/** Local builds can lack a PBF timestamp or bounds. Only complete records travel. */
export function osrmTransferMetadata(record: BuildRecord) {
  const parsed = transferMetadata.safeParse(record);
  if (!parsed.success || record.sourceFingerprints.length !== 1)
    throw Error(
      "Missing OSRM transfer metadata. Rebuild from an OSM extract with a replication timestamp and bounding box.",
    );
  const [source] = parsed.data.sources;
  if (
    !source ||
    parsed.data.sources.length !== 1 ||
    !isDeepStrictEqual(source, osmBuildSource(source.dataTimestamp))
  )
    throw Error("OSRM source credit does not match OpenStreetMap");
  return parsed.data;
}

const v2 = {
  ...transferMetadata.partial().shape,
  sourceFingerprints: z
    .array(z.strictObject({ id: string, sha256: digest, sizeBytes: size }))
    .min(1),
  artifactFingerprint: digest,
  coverage: z
    .strictObject({
      version: z.literal(1),
      boundaryDigest: digest,
      polygons: z
        .array(datasetMetadataSchema.shape.osmBoundary.unwrap().refine(supportedBoundary))
        .min(1)
        .max(256),
    })
    .optional(),
};
const recordShape = z.strictObject({ schemaVersion: z.literal(2), ...common, ...v2 });
type RecordShape = z.infer<typeof recordShape>;

export function bindBuildBoundaries(
  record: Pick<RecordShape, "service" | "sourceFingerprints" | "artifactFingerprint">,
  polygons: NonNullable<RecordShape["coverage"]>["polygons"],
) {
  const inputs = record.sourceFingerprints.map(({ id, sha256, sizeBytes }) => [
    id,
    sha256,
    sizeBytes,
  ]);
  const geometry = polygons.map(({ outer, exclusions }) => [outer, exclusions]);
  const boundaryDigest = createHash("sha256")
    .update(JSON.stringify([1, record.service, inputs, record.artifactFingerprint, geometry]))
    .digest("hex");
  return { version: 1 as const, boundaryDigest, polygons };
}
function validBuildCoverage(record: RecordShape) {
  const coverage = record.coverage;
  return (
    !coverage ||
    ((record.service === "osrm" || record.service === "tileserver") &&
      coverage.polygons.length === record.sourceFingerprints.length &&
      bindBuildBoundaries(record, coverage.polygons).boundaryDigest === coverage.boundaryDigest)
  );
}
export const buildRecordSchema = recordShape.refine(validBuildCoverage);
const layout = {
  dirs: z.array(string),
  directories: z.array(string),
  files: z.array(z.strictObject({ path: string, sizeBytes: size, sha256: digest })),
};

const schema = recordShape.extend(layout);

export { artifactFingerprint, safeArtifactPath } from "./artifact-path";
export function parseBundleManifest(text: string): BundleManifest {
  const result = schema.safeParse(JSON.parse(text));
  if (!result.success) throw Error("Bundle manifest is malformed");
  const m = result.data;
  const spec = buildArtifactSpec(m.service);
  if (JSON.stringify([...m.dirs].sort()) !== JSON.stringify([...spec.dirs].sort()))
    throw Error("Bundle artifact dirs do not match service");
  const names = new Set<string>();
  for (const name of [...m.directories, ...m.files.map((f) => f.path)]) {
    if (!safeArtifactPath(name) || !spec.dirs.some((d) => name === d || name.startsWith(`${d}/`)))
      throw Error("Bundle lists a path outside its artifact");
    if (names.has(name)) throw Error("Duplicate bundle manifest path");
    names.add(name);
  }
  const dirs = new Set(m.directories);
  for (const d of spec.dirs) if (!dirs.has(d)) throw Error("Bundle is missing artifact directory");
  for (const name of names) {
    const parent = name.split("/").slice(0, -1).join("/");
    if (
      parent &&
      spec.dirs.some((d) => parent === d || parent.startsWith(`${d}/`)) &&
      !dirs.has(parent)
    )
      throw Error("Bundle missing parent directory");
  }
  if (!m.runtimeImages[m.service])
    throw Error("Bundle has no runtime image binding; rebuild with the runtime image");
  if (new Set(m.sourceFingerprints.map((f) => f.id)).size !== m.sourceFingerprints.length)
    throw Error("Duplicate source ID");
  if (
    m.service === "osrm" &&
    m.requiredBytes !== undefined &&
    m.requiredBytes !== 2 * m.files.reduce((total, file) => total + file.sizeBytes, 0)
  )
    throw Error("OSRM space requirement differs from the graph size and one retained generation");
  if (m.artifactFingerprint !== artifactFingerprint(m.files))
    throw Error("Bundle artifact fingerprint failed verification");
  if (!validBuildCoverage(m)) throw Error("Build coverage does not match the archive or inputs");
  return m;
}
export async function runtimeImageMismatches(
  runtimeImages: Record<string, string>,
  rootDir: string,
): Promise<ImageMismatch[]> {
  const registry = new ServiceRegistry({ rootDir });
  await registry.load();
  return Object.entries(runtimeImages).flatMap(([service, bundle]) => {
    const loaded = registry.get(service);
    const local = loaded
      ? serviceContainerImageReference(loaded.manifest.container)
      : "(not installed)";
    return local === bundle ? [] : [{ service, bundle, local }];
  });
}

export const portableMotisSourcesSchema = z.strictObject({
  recipe: portableMotisRecipeSchema.optional(),
  version: z.literal(1),
  sourceFingerprints: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(512),
        sha256: digest,
        sizeBytes: size,
      }),
    )
    .max(10000),
  credentialRequirements: z.array(z.string().min(1).max(512)).max(1000),
});
