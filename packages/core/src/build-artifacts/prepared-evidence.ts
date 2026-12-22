/** Local output identity binding; portable build records never contain host identities. */
import { lstatSync } from "node:fs";
import { z } from "zod";
import {
  dataFileIdentitySchema,
  hashDataFile,
  inspectDataFile,
  sameDataFile,
  withDataDirectory,
  withDataDirectoryAsync,
} from "./data-evidence";
import type { FileIdentity } from "./filesystem";
import {
  artifactFingerprint,
  BUILD_RECORD_DIR,
  type BuildRecord,
  type BundleFile,
  bindBuildBoundaries,
  buildArtifactSpec,
  buildRecordSchema,
  safeArtifactPath,
} from "./manifest";

const fileSchema = z.strictObject({
  path: z.string().min(1).max(4096),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  ...dataFileIdentitySchema.shape,
});
export const preparedBuildEvidenceSchema = z.strictObject({
  schemaVersion: z.literal(1),
  record: buildRecordSchema,
  files: z.array(fileSchema).max(10000),
  inputs: z.array(fileSchema).max(10000).default([]),
});
export const PREPARED_EVIDENCE_BYTES = 16 * 1024 * 1024;
export function preparedArtifactPath(path: string): string {
  if (!safeArtifactPath(path)) throw Error("Invalid prepared path");
  return path;
}
/** Whether a build input the artifact leaves out, such as a linked source extract. */
export function excludedArtifactPath(path: string, dir: boolean, patterns: readonly string[]) {
  return patterns.some((pattern) =>
    pattern.startsWith("*.")
      ? path.endsWith(pattern.slice(1))
      : pattern.endsWith("/")
        ? (dir ? `${path}/` : path).startsWith(pattern)
        : path === pattern,
  );
}
export function incompletePreparedLayout(
  service: string,
  files: readonly { path: string; sizeBytes: number }[],
): string | null {
  const has = (p: string) => files.some((file) => file.path === p && file.sizeBytes > 0);
  if (
    service === "osrm" &&
    !["region.osrm.partition", "region.osrm.cells", "region.osrm.mldgr"].every((n) =>
      has(`osrm-graph/${n}`),
    )
  )
    return "The OSRM graph or required MLD companions are missing.";
  if (service === "otp" && !has("otp-graph/graph.obj"))
    return "The OTP graph.obj output is missing.";
  // Every build writes street detail; the basemap file is absent in hosted-basemap mode.
  if (service === "tileserver" && !has("tile-mbtiles/street_detail.mbtiles"))
    return "The street detail MBTiles output is missing.";
  return files.some((file) => file.sizeBytes > 0) ? null : "Prepared output files are missing.";
}
export async function capturePreparedBuildEvidence(options: {
  dataRoot: string;
  record: BuildRecord;
  signal?: AbortSignal;
  verifiedFiles?: readonly BundleFile[];
  localBoundaries?: NonNullable<BuildRecord["coverage"]>["polygons"];
  inputs?: z.infer<typeof fileSchema>[];
  /** Local publication journals pin the exact new metadata inode before rename. */
  beforePublish?: (inode: FileIdentity, bytes: string) => void;
}): Promise<BuildRecord> {
  const { dataRoot, signal } = options,
    spec = buildArtifactSpec(options.record.service),
    files: z.infer<typeof fileSchema>[] = [],
    known = new Map(options.verifiedFiles?.map((f) => [f.path, f]));
  let entries = 0;
  async function visit(path: string) {
    signal?.throwIfAborted();
    if (++entries > 10000) throw Error("Prepared metadata capacity exceeded");
    const physical = preparedArtifactPath(path),
      stat = withDataDirectory(dataRoot, physical.split("/").slice(0, -1).join("/"), (dir) =>
        lstatSync(dir.name(physical.split("/").at(-1) ?? "")),
      );
    if (stat.isSymbolicLink()) throw Error("Prepared artifact symlink refused");
    if (stat.isDirectory()) {
      if (excludedArtifactPath(path, true, spec.exclude)) return;
      const names = withDataDirectory(dataRoot, physical, (dir) => dir.listBounded(10000));
      for (const name of names) await visit(`${path}/${name}`);
    } else {
      if (excludedArtifactPath(path, false, spec.exclude)) return;
      const metadata = inspectDataFile(dataRoot, physical),
        previous = known.get(path);
      if (previous && previous.sizeBytes !== metadata.sizeBytes)
        throw Error("Imported output size changed before recording");
      const sha256 =
        previous?.sha256 ??
        (await withDataDirectoryAsync(dataRoot, physical.split("/").slice(0, -1).join("/"), (dir) =>
          hashDataFile(dir.name(physical.split("/").at(-1) ?? ""), signal),
        ));
      const hash = typeof sha256 === "string" ? sha256 : sha256.sha256;
      const after = inspectDataFile(dataRoot, physical);
      if (
        !sameDataFile(metadata, after) ||
        (typeof sha256 !== "string" &&
          !sameDataFile(after, {
            device: sha256.device,
            inode: sha256.inode,
            sizeBytes: sha256.sizeBytes,
            modifiedAtMs: sha256.modifiedAtMs,
            changedAtMs: sha256.changedAtMs,
          }))
      )
        throw Error("Prepared output changed before evidence publication");
      files.push({ path, sha256: hash, ...after });
      if (files.length > 10000) throw Error("Prepared evidence capacity exceeded");
    }
  }
  for (const dir of spec.dirs) await visit(dir);
  const bound = { ...options.record, artifactFingerprint: artifactFingerprint(files) };
  const record = buildRecordSchema.parse({
    ...bound,
    ...(options.localBoundaries &&
      !options.verifiedFiles && { coverage: bindBuildBoundaries(bound, options.localBoundaries) }),
    ...(options.record.service === "osrm"
      ? { requiredBytes: 2 * files.reduce((total, file) => total + file.sizeBytes, 0) }
      : {}),
  });
  const evidence = preparedBuildEvidenceSchema.parse({
    schemaVersion: 1,
    record,
    files,
    inputs: options.inputs ?? [],
  });
  const bytes = JSON.stringify(evidence);
  if (Buffer.byteLength(bytes) > PREPARED_EVIDENCE_BYTES)
    throw Error("Prepared evidence metadata capacity exceeded");
  withDataDirectory(dataRoot, "", (root) => {
    const records = root.directory(BUILD_RECORD_DIR, true);
    try {
      records.write(`${record.service}.evidence.json`, bytes, false, (inode) =>
        options.beforePublish?.(inode, bytes),
      );
    } finally {
      records.close();
    }
  });
  return record;
}
