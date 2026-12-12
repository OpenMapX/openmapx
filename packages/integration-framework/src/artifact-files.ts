import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { MAX_INTEGRATION_MANIFEST_BYTES } from "@openmapx/core/services/trusted-integration-schemas";
import {
  BACKEND_ENTRY_PATH,
  INTEGRATION_ARCHIVE_LIMITS,
  integrationArchiveEntryKind,
  MESSAGE_FILE_PATTERN,
  MIGRATION_FILE_PATTERN,
  WEB_ENTRY_PATH,
} from "@openmapx/extension-contracts/archive";
import type { ArtifactMetadata } from "@openmapx/extension-contracts/artifact";
import { PLATFORM_VERSION } from "@openmapx/extension-contracts/platform";
import {
  ARTIFACT_METADATA_FILE,
  assertAssetPathLength,
  MAX_LAYER_SELECTOR_PREVIEW_BYTES,
  manifestDeclaresBackendEntry,
  manifestDeclaresMigrations,
  manifestDeclaresWebEntry,
  oversizedArtifactFile,
  regularDirectory,
  resolveLayerSelectorPreview,
  tooManyAssetFiles,
} from "./artifact-layout";

// The artifact contract. Packaging copies exactly these entries into a fresh
// staging directory; everything else in the source tree — dotfiles, `.env*`,
// VCS data, sources, tests, source maps, lockfiles, `node_modules`, caches,
// files below `assets/` outside the archive layout — is simply never
// collected, so it cannot leak into a release even if it sits next to a
// declared file.
const MAX_LOCALE_FILES = 100;
const MAX_LOCALE_BYTES = 256 * 1024;
const MAX_LEGAL_BYTES = 1024 * 1024;
const LOCALE_NAME = /^[a-z0-9-]{2,35}\.json$/;
const LEGAL_FILE = /^(?:licen[cs]e|copying|notice)(?:\.(?:md|txt))?$/i;

interface StagedFile {
  /** Path relative to the artifact root. */
  relativePath: string;
  /** Absolute source path, or null when the contents are generated. */
  absoluteSource: string | null;
  contents?: string;
  sizeBytes: number;
}

/** `lstat` a candidate without following links; return null when unusable. */
function regularFile(absolute: string): { size: number } | null {
  try {
    const stats = lstatSync(absolute);
    // A symlink, socket, device, FIFO, or hard-linked file is never packaged.
    if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1) return null;
    return { size: Number(stats.size) };
  } catch {
    return null;
  }
}

function collectStagedFile(
  directory: string,
  relativePath: string,
  maxBytes: number,
  required: boolean,
): StagedFile | null {
  const absolute = join(directory, relativePath);
  const stats = regularFile(absolute);
  if (!stats) {
    if (required) {
      throw new Error(`Required artifact file ${relativePath} is missing or is not a regular file`);
    }
    return null;
  }
  if (stats.size > maxBytes) throw oversizedArtifactFile(relativePath, maxBytes);
  return { relativePath, absoluteSource: absolute, sizeBytes: stats.size };
}

/**
 * Build the exact list of files the artifact may contain. Generated metadata and
 * license output are produced as in-memory contents so packaging never mutates
 * the caller's source directory.
 */
export function collectArtifactFiles(
  directory: string,
  manifest: Record<string, unknown>,
  generated: { metadata: string; licenses: string | null },
): StagedFile[] {
  const files: StagedFile[] = [];
  // The operations agent reads no larger manifest; an artifact with one would
  // install nowhere.
  const manifestFile = collectStagedFile(
    directory,
    "manifest.json",
    MAX_INTEGRATION_MANIFEST_BYTES,
    true,
  );
  if (manifestFile) files.push(manifestFile);

  files.push({
    relativePath: ARTIFACT_METADATA_FILE,
    absoluteSource: null,
    contents: generated.metadata,
    sizeBytes: Buffer.byteLength(generated.metadata, "utf8"),
  });
  if (generated.licenses !== null) {
    files.push({
      relativePath: "dist/licenses.json",
      absoluteSource: null,
      contents: generated.licenses,
      sizeBytes: Buffer.byteLength(generated.licenses, "utf8"),
    });
  }

  // Locale files, by exact name shape and count.
  const stringsDir = join(directory, "strings");
  if (regularDirectory(stringsDir)) {
    const names = readdirSync(stringsDir)
      .filter((name) => LOCALE_NAME.test(name))
      .sort();
    if (names.length > MAX_LOCALE_FILES) {
      throw new Error(`Artifact declares more than ${MAX_LOCALE_FILES} locale files`);
    }
    for (const name of names) {
      const staged = collectStagedFile(directory, `strings/${name}`, MAX_LOCALE_BYTES, false);
      if (staged) files.push(staged);
    }
  }

  // Only the exact manifest-referenced preview, after the safe relative-path
  // validator has already run.
  const preview = resolveLayerSelectorPreview(directory, manifest);
  if (preview) {
    // `resolveLayerSelectorPreview` returns a realpath, so the relative path
    // has to be taken against the canonical root too — otherwise a symlinked
    // temp root (macOS `/var` -> `/private/var`) yields an escaping path.
    const relativePreview = relative(realpathSync(directory), preview).split(sep).join("/");
    const staged = collectStagedFile(
      directory,
      relativePreview,
      MAX_LAYER_SELECTOR_PREVIEW_BYTES,
      true,
    );
    if (staged) files.push(staged);
  }

  for (const legal of readdirSync(directory)
    .filter((name) => LEGAL_FILE.test(name))
    .sort()) {
    const staged = collectStagedFile(directory, legal, MAX_LEGAL_BYTES, false);
    if (staged) files.push(staged);
  }

  if (manifestDeclaresBackendEntry(manifest)) {
    const bundle = collectStagedFile(
      directory,
      BACKEND_ENTRY_PATH,
      INTEGRATION_ARCHIVE_LIMITS.backendEntryBytes,
      true,
    );
    if (bundle) files.push(bundle);
  }

  if (manifestDeclaresMigrations(manifest)) {
    for (const name of readdirSync(join(directory, "migrations")).sort()) {
      const path = `migrations/${name}`;
      if (!MIGRATION_FILE_PATTERN.test(path)) continue;
      const staged = collectStagedFile(
        directory,
        path,
        INTEGRATION_ARCHIVE_LIMITS.migrationBytes,
        true,
      );
      if (staged) files.push(staged);
    }
  }

  if (manifestDeclaresWebEntry(manifest)) {
    const bundle = collectStagedFile(
      directory,
      WEB_ENTRY_PATH,
      INTEGRATION_ARCHIVE_LIMITS.webEntryBytes,
      true,
    );
    if (bundle) files.push(bundle);
  }

  const messagesDirectory = join(directory, "messages");
  if (regularDirectory(messagesDirectory)) {
    for (const name of readdirSync(messagesDirectory).sort()) {
      const path = `messages/${name}`;
      if (!MESSAGE_FILE_PATTERN.test(path)) continue;
      const staged = collectStagedFile(
        directory,
        path,
        INTEGRATION_ARCHIVE_LIMITS.messageBytes,
        true,
      );
      if (staged) files.push(staged);
    }
  }

  // A layer-selector preview stored under `assets/` is already staged above.
  const staged = new Set(files.map((file) => file.relativePath));
  const assets = collectAssetFiles(directory).filter((file) => !staged.has(file.relativePath));
  // An install counts every file below `assets/`, including a preview whose
  // name the asset pattern would not have collected.
  const stagedUnderAssets = files.filter((file) => file.relativePath.startsWith("assets/")).length;
  if (assets.length + stagedUnderAssets > INTEGRATION_ARCHIVE_LIMITS.assetFiles) {
    throw tooManyAssetFiles();
  }
  files.push(...assets);

  const seen = new Set<string>();
  for (const file of files) {
    if (seen.has(file.relativePath)) {
      throw new Error(`Artifact would contain ${file.relativePath} twice`);
    }
    seen.add(file.relativePath);
  }
  // Code-unit ordering keeps the manifest of included files reproducible
  // regardless of the host locale.
  return files.sort((left, right) => (left.relativePath < right.relativePath ? -1 : 1));
}

/**
 * Every regular, single-link file below `assets/` whose path the archive
 * layout admits. Anything else there (hidden files, links, names outside the
 * pattern, deeper trees) is left behind like any other source-tree residue;
 * a path too long to be served is refused.
 */
function collectAssetFiles(directory: string): StagedFile[] {
  const files: StagedFile[] = [];
  const walk = (relativeDirectory: string): void => {
    const absoluteDirectory = join(directory, relativeDirectory);
    if (!regularDirectory(absoluteDirectory)) return;
    for (const name of readdirSync(absoluteDirectory).sort()) {
      const path = `${relativeDirectory}/${name}`;
      assertAssetPathLength(path);
      if (integrationArchiveEntryKind(path) !== "asset") continue;
      if (regularDirectory(join(directory, path))) {
        walk(path);
        continue;
      }
      if (!regularFile(join(directory, path))) continue;
      if (files.length === INTEGRATION_ARCHIVE_LIMITS.assetFiles) throw tooManyAssetFiles();
      const staged = collectStagedFile(
        directory,
        path,
        INTEGRATION_ARCHIVE_LIMITS.assetBytes,
        true,
      );
      if (staged) files.push(staged);
    }
  };
  walk("assets");
  return files;
}

// Fixed build stamp so the same source always produces byte-identical output.
export const DETERMINISTIC_TIMESTAMP = "1970-01-01T00:00:00Z";

/**
 * Build in memory to keep the authoring tree untouched.
 */
export function buildArtifactMetadata(
  manifest: Record<string, unknown>,
  builtAt: string,
): string | null {
  if (typeof manifest.id !== "string") return null;
  const metadata: ArtifactMetadata = {
    schemaVersion: 1,
    id: manifest.id,
    platformVersion: PLATFORM_VERSION,
    builtAt,
  };
  return JSON.stringify(metadata, null, 2);
}
