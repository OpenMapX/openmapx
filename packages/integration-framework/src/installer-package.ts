import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { scanLicenses } from "@openmapx/core/licenses";
import { assertTrustedConfigurationSchema } from "@openmapx/core/services/configuration-schema";
import {
  buildArtifactMetadata,
  collectArtifactFiles,
  DETERMINISTIC_TIMESTAMP,
} from "./artifact-files";
import {
  assertArtifactLayout,
  assertCompatibleManifestProtocol,
  readManifest,
} from "./artifact-layout";
import { createDeterministicTarGz, deterministicTarSize } from "./deterministic-tar";
import { COMMUNITY, DEFAULT_MAX_ARTIFACT_BYTES, resolveInstallTarget } from "./installer-fs";
import { validateManifest } from "./manifest";

export interface PackageOptions {
  rootDir: string;
  /** Installed community integration id. */
  id?: string;
  /** Explicit source directory, useful before an integration is installed. */
  source?: string;
  outFile: string;
  onLog?: (line: string, stream: "stdout" | "stderr") => void;
  signal?: AbortSignal;
  /**
   * Report the exact allowlisted file list and total bytes without writing an
   * archive. Never prints file contents.
   */
  dryRun?: boolean;
}

export interface PackageResult {
  id: string;
  artifactPath: string;
  /** Relative paths included in the artifact, sorted. */
  files?: string[];
  /** Total bytes of the included files. */
  totalBytes?: number;
}

export async function packageIntegration(opts: PackageOptions): Promise<PackageResult> {
  const directory = opts.source
    ? resolve(opts.source)
    : opts.id
      ? resolveInstallTarget(opts.rootDir, opts.id)
      : "";
  if (!directory) throw new Error("Either package source or id is required");
  if (!existsSync(directory) || !statSync(directory).isDirectory()) {
    throw new Error(`Package source ${directory} is not an existing directory`);
  }

  const manifest = readManifest(directory);
  if (!manifest || typeof manifest.id !== "string") {
    throw new Error(`No manifest.json with a string id in ${directory}`);
  }
  const validation = validateManifest(manifest, COMMUNITY);
  if (!validation.valid) {
    throw new Error(`Manifest validation failed:\n  - ${validation.errors.join("\n  - ")}`);
  }
  assertCompatibleManifestProtocol(manifest);
  assertTrustedConfigurationSchema(manifest.configSchema as Record<string, unknown> | undefined);
  assertArtifactLayout(directory, manifest, "source");

  // Authoring dependencies and sources may exist in the source tree. The
  // explicit file allowlist below never stages them; received artifacts are
  // checked as complete installed trees before publication.

  // Generated in memory, not written into the caller's tree: packaging must
  // leave the source directory byte-for-byte unchanged.
  const metadata = buildArtifactMetadata(
    manifest,
    // Deterministic: two packages built from the same source must be identical.
    DETERMINISTIC_TIMESTAMP,
  );
  if (metadata === null) throw new Error("Could not build artifact metadata");
  // Ship a license manifest alongside the bundles so OpenMapX's /licenses
  // page can surface the deps the artifact bundled in. Best-effort — only
  // emits when the source tree has a package.json with reachable deps.
  const licenses = buildArtifactLicenses(directory, manifest, opts.onLog);

  const files = collectArtifactFiles(directory, manifest, { metadata, licenses });
  const totalBytes = files.reduce((sum, file) => sum + file.sizeBytes, 0);
  const relativePaths = files.map((file) => file.relativePath);
  // Every install bounds the extracted tar by this size; refuse an artifact
  // that would exceed it before any contents are read into memory.
  const tarBytes = deterministicTarSize(
    files.map((file) => ({ path: file.relativePath, sizeBytes: file.sizeBytes })),
  );
  if (tarBytes > DEFAULT_MAX_ARTIFACT_BYTES) {
    throw new Error(
      `Artifact would expand to ${tarBytes} bytes; an install accepts at most ${DEFAULT_MAX_ARTIFACT_BYTES}`,
    );
  }

  if (opts.dryRun) {
    // The list and the byte total only — never file contents.
    for (const file of files)
      opts.onLog?.(`${file.relativePath} (${file.sizeBytes} bytes)`, "stdout");
    opts.onLog?.(`${files.length} files, ${totalBytes} bytes`, "stdout");
    return {
      id: manifest.id,
      artifactPath: resolve(opts.outFile),
      files: relativePaths,
      totalBytes,
    };
  }

  // Built in memory from the exact allowlisted set. Platform `tar` dialects
  // disagree about the flags that make output reproducible, so the archive is
  // written with fixed ustar headers instead of shelling out.
  const artifact = createDeterministicTarGz(
    files.map((file) => ({
      path: file.relativePath,
      contents:
        file.absoluteSource === null
          ? Buffer.from(file.contents ?? "", "utf-8")
          : readFileSync(file.absoluteSource),
    })),
  );
  // Every install also bounds the compressed file, and gzip enlarges
  // incompressible content such as already-compressed images or tiles.
  if (artifact.length > DEFAULT_MAX_ARTIFACT_BYTES) {
    throw new Error(
      `Artifact would be ${artifact.length} bytes; an install accepts at most ${DEFAULT_MAX_ARTIFACT_BYTES}`,
    );
  }
  mkdirSync(dirname(resolve(opts.outFile)), { recursive: true });
  writeFileSync(resolve(opts.outFile), artifact);

  return {
    id: manifest.id,
    artifactPath: resolve(opts.outFile),
    files: relativePaths,
    totalBytes,
  };
}

/** The same license manifest, returned instead of written into the source tree. */
function buildArtifactLicenses(
  directory: string,
  manifest: Record<string, unknown>,
  onLog: PackageOptions["onLog"],
): string | null {
  const pkgJsonPath = join(directory, "package.json");
  if (!existsSync(pkgJsonPath)) return null;
  let notices: ReturnType<typeof scanLicenses> = [];
  try {
    notices = scanLicenses({
      rootPackageJsonPaths: [pkgJsonPath],
      skipSubtreeNamePrefixes: ["@openmapx/"],
      includeLocalPackages: true,
    });
  } catch (err) {
    onLog?.(`license scan skipped: ${(err as Error).message}`, "stderr");
    return null;
  }
  if (notices.length === 0) return null;
  for (const notice of notices) {
    if (!notice.licenseText?.trim()) {
      onLog?.(
        `WARNING: ${notice.name}@${notice.version} has no licence text in the dependency notice. Obtain the upstream LICENSE and include it in the dependency, or choose a dependency that ships its full licence text before distributing.`,
        "stderr",
      );
    }
  }
  onLog?.(`license manifest → dist/licenses.json (${notices.length} entries)`, "stdout");
  return `${JSON.stringify({ integrationId: manifest.id, notices }, null, 2)}\n`;
}
