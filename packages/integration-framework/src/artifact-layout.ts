import {
  constants as C,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { assertTrustedConfigurationSchema } from "@openmapx/core/services/configuration-schema";
import {
  assertTrustedIntegrationDirectory,
  MAX_INTEGRATION_MANIFEST_BYTES,
} from "@openmapx/core/services/trusted-integration-schemas";
import {
  BACKEND_ENTRY_PATH,
  checkIntegrationMessages,
  INTEGRATION_ARCHIVE_LIMITS,
  integrationArchiveEntryKind,
  MESSAGE_FILE_PATTERN,
  MIGRATION_FILE_PATTERN,
  migrationSequenceProblem,
  WEB_ENTRY_PATH,
} from "@openmapx/extension-contracts/archive";
import { validateArtifactMetadata as validatePortableArtifactMetadata } from "@openmapx/extension-contracts/artifact";
import {
  HOST_PLATFORM_VERSIONS,
  type IntegrationProtocols,
  integrationIncompatibility,
} from "@openmapx/extension-contracts/platform";

const MAX_AGENT_INTEGRATION_ID_LENGTH = 64;
/**
 * Refuse a `manifest.json` the agent would not read: a symbolic link, a file
 * hard-linked to another, or one larger than the agent reads. Checked before
 * the manifest is parsed, since parsing would follow a link.
 */
export function assertManifestFile(directory: string): void {
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(join(directory, "manifest.json"));
  } catch {
    return; // Missing: reported when the manifest is read.
  }
  if (stats.isSymbolicLink()) {
    throw new Error("manifest.json must be a regular file, not a symbolic link");
  }
  if (!stats.isFile()) throw new Error("manifest.json must be a regular file");
  if (stats.nlink !== 1) {
    throw new Error("manifest.json must not be hard-linked to another file");
  }
  if (stats.size > MAX_INTEGRATION_MANIFEST_BYTES) {
    throw new Error(`manifest.json exceeds the ${MAX_INTEGRATION_MANIFEST_BYTES / 1024} KiB limit`);
  }
}

/**
 * The checks the operations agent's loader applies, run on the staged tree
 * after its modes are set: anything it would reject is refused here, before
 * it replaces an installed integration.
 */
export function assertAgentLoads(directory: string, id: string): void {
  if (id.length > MAX_AGENT_INTEGRATION_ID_LENGTH) {
    throw new Error(
      `Integration id "${id}" is longer than the ${MAX_AGENT_INTEGRATION_ID_LENGTH} characters the operations agent loads`,
    );
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(
      readFileSync(join(directory, "manifest.json")),
    );
  } catch {
    throw new Error("manifest.json is not valid UTF-8");
  }
  const manifest = readManifest(directory);
  try {
    assertTrustedConfigurationSchema(manifest?.configSchema as Record<string, unknown> | undefined);
  } catch (error) {
    throw new Error(
      `configSchema uses a construct the operations agent does not accept: ${(error as Error).message}`,
    );
  }
  try {
    assertTrustedIntegrationDirectory(directory, id);
  } catch {
    throw new Error("The operations agent would not load the installed files");
  }
}

export const MAX_LAYER_SELECTOR_PREVIEW_BYTES = 64 * 1024;
function readBoundedJson(path: string, limit: number): unknown {
  const fd = openSync(path, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.size > BigInt(limit))
      throw Error("Integration JSON metadata exceeds its size limit");
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw Error("Integration JSON metadata changed");
      offset += count;
    }
    const after = fstatSync(fd, { bigint: true }),
      named = lstatSync(path, { bigint: true });
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs ||
      named.dev !== before.dev ||
      named.ino !== before.ino
    )
      throw Error("Integration JSON metadata changed");
    return JSON.parse(bytes.toString("utf8"));
  } finally {
    closeSync(fd);
  }
}
export function readManifest(directory: string): Record<string, unknown> | null {
  const manifestPath = join(directory, "manifest.json");
  if (!existsSync(manifestPath)) return null;
  try {
    return readBoundedJson(manifestPath, 1024 * 1024) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Resolve and validate the static layer-selector preview declared by a manifest.
 * The returned path is canonical and guaranteed to remain inside the integration root.
 */
export function resolveLayerSelectorPreview(
  directory: string,
  manifest: Record<string, unknown>,
): string | null {
  const frontend = manifest.frontend;
  if (!frontend || typeof frontend !== "object") return null;
  const layerSelector = (frontend as Record<string, unknown>).layerSelector;
  if (!layerSelector || typeof layerSelector !== "object") return null;
  const preview = (layerSelector as Record<string, unknown>).preview;
  if (preview === undefined || preview === null) return null;

  const prefix = "frontend.layerSelector.preview";
  if (typeof preview !== "string" || !preview.toLowerCase().endsWith(".svg")) {
    throw new Error(`${prefix} must reference an SVG file`);
  }

  const root = resolve(directory);
  const candidate = resolve(root, preview);
  if (candidate === root || !candidate.startsWith(`${root}${sep}`)) {
    throw new Error(`${prefix} escapes the integration directory`);
  }
  if (!existsSync(candidate)) {
    throw new Error(`${prefix} file is missing`);
  }

  const canonicalRoot = realpathSync(root);
  const canonical = realpathSync(candidate);
  if (canonical === canonicalRoot || !canonical.startsWith(`${canonicalRoot}${sep}`)) {
    throw new Error(`${prefix} escapes the integration directory through a symlink`);
  }
  const stats = statSync(canonical);
  if (!stats.isFile()) {
    throw new Error(`${prefix} must be a regular file`);
  }
  if (stats.size > MAX_LAYER_SELECTOR_PREVIEW_BYTES) {
    throw new Error(`${prefix} exceeds the 64 KiB size limit`);
  }
  return canonical;
}

export function oversizedArtifactFile(relativePath: string, maxBytes: number): Error {
  return new Error(`Artifact file ${relativePath} exceeds its ${maxBytes}-byte limit`);
}

export function tooManyAssetFiles(): Error {
  return new Error(`Artifact holds more than ${INTEGRATION_ARCHIVE_LIMITS.assetFiles} asset files`);
}

/**
 * An asset path the file route would never serve. Refused rather than left
 * behind or installed unserved, so an asset URL never answers 404.
 */
export function assertAssetPathLength(path: string): void {
  if (path.length > INTEGRATION_ARCHIVE_LIMITS.pathLength) {
    throw new Error(
      `Asset path ${path} is longer than ${INTEGRATION_ARCHIVE_LIMITS.pathLength} characters, the longest path the web app serves`,
    );
  }
}

export function regularDirectory(absolute: string): boolean {
  try {
    const stats = lstatSync(absolute);
    return stats.isDirectory() && !stats.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * The archive layout's asset limits, for a tree published as it is. Every
 * entry below `assets/` counts, since all of it is published; links are
 * counted but not followed. A path too long to be served is refused.
 */
function assertInstallableAssets(directory: string): void {
  let count = 0;
  const walk = (relativeDirectory: string): void => {
    const entries = readdirSync(join(directory, relativeDirectory), { withFileTypes: true });
    for (const entry of entries) {
      const path = `${relativeDirectory}/${entry.name}`;
      assertAssetPathLength(path);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (++count > INTEGRATION_ARCHIVE_LIMITS.assetFiles) throw tooManyAssetFiles();
      const stats = lstatSync(join(directory, path));
      if (stats.isFile() && stats.size > INTEGRATION_ARCHIVE_LIMITS.assetBytes)
        throw oversizedArtifactFile(path, INTEGRATION_ARCHIVE_LIMITS.assetBytes);
    }
  };
  if (regularDirectory(join(directory, "assets"))) walk("assets");
}

export const ARTIFACT_METADATA_FILE = "openmapx-artifact.json";
export function manifestDeclaresBackendEntry(manifest: Record<string, unknown>): boolean {
  const backend = manifest.backend;
  return (
    typeof backend === "object" &&
    backend !== null &&
    typeof (backend as Record<string, unknown>).entry === "string"
  );
}

export function manifestDeclaresMigrations(manifest: Record<string, unknown>): boolean {
  const database = manifest.database;
  return (
    typeof database === "object" &&
    database !== null &&
    (database as Record<string, unknown>).migrations === true
  );
}

function lstatOrNull(path: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/** Root files that mean the tree holds backend source instead of its bundle. */
const UNBUNDLED_BACKEND_SOURCES = ["index.ts", "index.js"] as const;
/** Directories of an authoring tree that packaging never collects or inspects. */
const AUTHORING_ONLY_DIRECTORIES = new Set(["node_modules", ".git"]);

/** The first native add-on below `directory`, without following links. */
function findNativeAddOn(directory: string, skipAuthoringDirectories: boolean): string | null {
  const walk = (relativeDirectory: string): string | null => {
    const entries = readdirSync(join(directory, relativeDirectory), { withFileTypes: true });
    for (const entry of entries) {
      const path = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      // Case-insensitive: a case-insensitive filesystem loads `x.NODE` for `./x.node`.
      if (/\.node$/i.test(entry.name)) return path;
      if (!entry.isDirectory()) continue;
      if (
        skipAuthoringDirectories &&
        !relativeDirectory &&
        AUTHORING_ONLY_DIRECTORIES.has(entry.name)
      )
        continue;
      const found = walk(path);
      if (found) return found;
    }
    return null;
  };
  return walk("");
}

/**
 * The backend layout rules. An installed tree is published as it is, so it is
 * also refused when it holds unbundled source at its root; a packaged source
 * tree is collected from an allowlist, so its sources are simply left behind
 * and its authoring dependencies are not inspected.
 */
function assertBackendLayout(
  directory: string,
  manifest: Record<string, unknown>,
  tree: "installed" | "source",
): void {
  const bundle = lstatOrNull(join(directory, BACKEND_ENTRY_PATH));
  if (manifestDeclaresBackendEntry(manifest)) {
    if (!bundle?.isFile())
      throw new Error(`Manifest declares backend.entry but ${BACKEND_ENTRY_PATH} is missing`);
  } else if (bundle) {
    throw new Error(
      `${BACKEND_ENTRY_PATH} is present but the manifest does not declare backend.entry`,
    );
  }
  if (
    tree === "installed" &&
    UNBUNDLED_BACKEND_SOURCES.some((name) => lstatOrNull(join(directory, name)) !== null)
  ) {
    throw new Error(`Unbundled backend source cannot be installed; build ${BACKEND_ENTRY_PATH}`);
  }
  if (bundle && bundle.size > INTEGRATION_ARCHIVE_LIMITS.backendEntryBytes) {
    throw new Error(
      `${BACKEND_ENTRY_PATH} exceeds ${INTEGRATION_ARCHIVE_LIMITS.backendEntryBytes} bytes`,
    );
  }
  if (findNativeAddOn(directory, tree === "source") !== null) {
    throw new Error("Native add-ons cannot be installed");
  }
  const migrations = join(directory, "migrations");
  if (manifestDeclaresMigrations(manifest)) {
    const isMigration = (name: string) => MIGRATION_FILE_PATTERN.test(`migrations/${name}`);
    const present = regularDirectory(migrations) ? readdirSync(migrations).sort() : [];
    // Packaging collects only migration files; an installed tree is published
    // whole, so anything else there is refused by the sequence check below.
    const names = tree === "source" ? present.filter(isMigration) : present;
    if (!names.some(isMigration)) {
      throw new Error(
        "Manifest declares database.migrations but migrations/ holds no migration file",
      );
    }
    if (names.length > INTEGRATION_ARCHIVE_LIMITS.migrationFiles) {
      throw new Error(
        `migrations/ holds more than ${INTEGRATION_ARCHIVE_LIMITS.migrationFiles} files`,
      );
    }
    for (const name of names) {
      const stats = lstatOrNull(join(migrations, name));
      if (!stats?.isFile()) throw new Error(`migrations/${name} is not a regular file`);
      if (stats.size > INTEGRATION_ARCHIVE_LIMITS.migrationBytes) {
        throw new Error(
          `migrations/${name} exceeds ${INTEGRATION_ARCHIVE_LIMITS.migrationBytes} bytes`,
        );
      }
    }
    const problem = migrationSequenceProblem(names);
    if (problem !== null) throw new Error(problem);
  } else if (lstatOrNull(migrations) !== null) {
    throw new Error("migrations/ is present but the manifest does not declare database.migrations");
  }
}

/**
 * Refuses an installed tree whose backend code the host could not load as
 * one verified, prebuilt bundle: a bundle the manifest does not declare (or
 * the reverse), unbundled source, an oversized bundle, native add-ons, and
 * migrations that are undeclared, oversized or not numbered in sequence.
 */
export function assertInstallableBackend(
  directory: string,
  manifest: Record<string, unknown>,
): void {
  assertBackendLayout(directory, manifest, "installed");
}

function frontendDeclaration(manifest: Record<string, unknown>): Record<string, unknown> {
  const frontend = manifest.frontend;
  return typeof frontend === "object" && frontend !== null
    ? (frontend as Record<string, unknown>)
    : {};
}

export function manifestDeclaresWebEntry(manifest: Record<string, unknown>): boolean {
  return typeof frontendDeclaration(manifest).entry === "string";
}

/** Slots the web app can only fill with the integration's own bundle. */
const CODE_SLOT_FLAGS = ["mapLayer", "legend", "mapControl"] as const;

function manifestDeclaresCodeSlot(manifest: Record<string, unknown>): boolean {
  const frontend = frontendDeclaration(manifest);
  // A panel is declared by its options object, the other slots by a flag.
  return (
    CODE_SLOT_FLAGS.some((flag) => frontend[flag] === true) ||
    (typeof frontend.panel === "object" && frontend.panel !== null)
  );
}

/** The directory of the web entry, which holds nothing else. */
const WEB_DIRECTORY = "dist/web";

/** Where builds before the web bundle placed their browser code. */
const RETIRED_FRONTEND_BUNDLE_PATH = "dist/frontend/index.js";

/**
 * Every file below `messages/`, each a `messages/<locale>.json` the web app
 * can load: within the archive limits, UTF-8, JSON, and of the shape it
 * accepts, so an author learns of a bad file when packaging, not from a
 * console in a visitor's browser.
 */
function assertInstallableMessages(directory: string): void {
  const messages = join(directory, "messages");
  if (lstatOrNull(messages) === null) return;
  if (!regularDirectory(messages)) throw new Error("messages/ is not a directory");
  // Hidden files such as `.DS_Store` are left alone, as below `assets/` and
  // `strings/`: packaging never collects them and the file route never serves them.
  const names = readdirSync(messages)
    .filter((name) => !name.startsWith("."))
    .sort();
  if (names.length > INTEGRATION_ARCHIVE_LIMITS.messageFiles) {
    throw new Error(
      `messages/ holds more than ${INTEGRATION_ARCHIVE_LIMITS.messageFiles} message files`,
    );
  }
  for (const name of names) {
    const path = `messages/${name}`;
    if (!MESSAGE_FILE_PATTERN.test(path)) {
      throw new Error(
        `${path} is not named messages/<locale>.json with a lower-case locale such as en or pt-br`,
      );
    }
    const file = lstatOrNull(join(directory, path));
    if (!file?.isFile()) throw new Error(`${path} is not a regular file`);
    if (file.size > INTEGRATION_ARCHIVE_LIMITS.messageBytes) {
      throw new Error(`${path} exceeds ${INTEGRATION_ARCHIVE_LIMITS.messageBytes} bytes`);
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(join(directory, path)));
    } catch {
      throw new Error(`${path} is not UTF-8`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`${path} is not valid JSON`);
    }
    const checked = checkIntegrationMessages(parsed);
    if (!checked.ok) throw new Error(`${path}: ${checked.reason}`);
  }
}

/**
 * Nothing below `dist/web/` but the entry. An installed tree is published as
 * it is, so a chunk or source map there would reach every visitor outside the
 * entry's size limit; a source tree ignores the sibling `dist/web/index.mjs.map`
 * written by `build --sourcemap` (packaging never collects it, matching the
 * backend map), while still refusing chunks and other unexpected files.
 */
function assertOnlyWebEntry(directory: string, tree: "installed" | "source"): void {
  const web = join(directory, WEB_DIRECTORY);
  if (lstatOrNull(web) === null) return;
  // Packaging would otherwise follow a linked directory and silently leave
  // anything beside the entry behind.
  if (!regularDirectory(web)) throw new Error(`${WEB_DIRECTORY} is not a directory`);
  for (const name of readdirSync(web).sort()) {
    const path = `${WEB_DIRECTORY}/${name}`;
    if (integrationArchiveEntryKind(path) === "web-entry") continue;
    if (tree === "source" && path === `${WEB_ENTRY_PATH}.map`) continue;
    throw new Error(
      `${path} is not part of the archive layout; an extension's browser code must be one bundled file, ${WEB_ENTRY_PATH}`,
    );
  }
}

/**
 * Every `dataSources[].logoAsset` names a regular file the tree ships,
 * reached through real directories. The manifest rule checks only the
 * path's shape; without this a credit would show a broken image, and the
 * file route never serves through a link.
 */
function assertShippedSourceLogos(directory: string, manifest: Record<string, unknown>): void {
  const sources = Array.isArray(manifest.dataSources) ? manifest.dataSources : [];
  for (const source of sources) {
    if (typeof source !== "object" || source === null) continue;
    const { sourceId, logoAsset } = source as Record<string, unknown>;
    if (typeof logoAsset !== "string") continue;
    const segments = logoAsset.split("/");
    for (let depth = 1; depth <= segments.length; depth++) {
      const entry = lstatOrNull(join(directory, ...segments.slice(0, depth)));
      if (!entry) {
        throw new Error(
          `Data source ${String(sourceId)} declares logoAsset ${logoAsset} but the file is missing`,
        );
      }
      const regular = depth === segments.length ? entry.isFile() : entry.isDirectory();
      if (!regular) {
        throw new Error(
          `Data source ${String(sourceId)} logoAsset ${logoAsset} is not a regular file`,
        );
      }
      // Packaging leaves a hard-linked file behind, as it does every other.
      if (depth === segments.length && entry.nlink !== 1) {
        throw new Error(
          `Data source ${String(sourceId)} logoAsset ${logoAsset} is hard-linked, and packaging takes no hard-linked file`,
        );
      }
    }
  }
}

function assertFrontendLayout(
  directory: string,
  manifest: Record<string, unknown>,
  tree: "installed" | "source",
): void {
  const declared = manifestDeclaresWebEntry(manifest);
  if (!declared && manifestDeclaresCodeSlot(manifest)) {
    throw new Error(
      "manifest.frontend.entry: required when the manifest declares mapLayer, legend, panel or mapControl",
    );
  }
  const bundle = lstatOrNull(join(directory, WEB_ENTRY_PATH));
  if (declared) {
    if (!bundle)
      throw new Error(`Manifest declares frontend.entry but ${WEB_ENTRY_PATH} is missing`);
    // The file route never serves through a link, so a linked bundle would
    // install and then never load.
    if (!bundle.isFile()) throw new Error(`${WEB_ENTRY_PATH} is not a regular file`);
  } else if (bundle) {
    throw new Error(
      `${WEB_ENTRY_PATH} is present but the manifest does not declare frontend.entry`,
    );
  }
  if (bundle && bundle.size > INTEGRATION_ARCHIVE_LIMITS.webEntryBytes) {
    throw new Error(`${WEB_ENTRY_PATH} exceeds ${INTEGRATION_ARCHIVE_LIMITS.webEntryBytes} bytes`);
  }
  assertOnlyWebEntry(directory, tree);
  if (lstatOrNull(join(directory, RETIRED_FRONTEND_BUNDLE_PATH)) !== null) {
    throw new Error(`${RETIRED_FRONTEND_BUNDLE_PATH} is not supported; build ${WEB_ENTRY_PATH}`);
  }
  assertInstallableMessages(directory);
  assertShippedSourceLogos(directory, manifest);
}

/**
 * Refuses a tree whose browser code, messages or source logos the web app
 * could not load: a web bundle the manifest does not declare (or the
 * reverse), a slot that needs code without the bundle, an oversized bundle,
 * the retired bundle path, message files outside the archive layout, and a
 * declared source logo the tree does not ship. Unbundled UI source at the
 * root (`map-layer.tsx` and the like) is neither refused nor served.
 */
export function assertInstallableFrontend(
  directory: string,
  manifest: Record<string, unknown>,
): void {
  assertFrontendLayout(directory, manifest, "installed");
}

export function integrationBackendBundlePath(directory: string): string {
  return join(directory, BACKEND_ENTRY_PATH);
}

export function assertCompatibleManifestProtocol(manifest: Record<string, unknown>): void {
  const problem = integrationIncompatibility(manifest as unknown as IntegrationProtocols);
  if (problem) {
    throw new Error(
      `Extension ${problem.reason === "webPlatform" ? "web " : ""}protocol ${problem.required} is not compatible with ${HOST_PLATFORM_VERSIONS[problem.reason]}`,
    );
  }
}

function assertNoShippedNodeModules(directory: string): void {
  if (existsSync(join(directory, "node_modules"))) {
    throw new Error(
      `Integration artifacts must not ship a node_modules/ directory; bundle dependencies into ${BACKEND_ENTRY_PATH}`,
    );
  }
}

export function validateArtifactMetadata(
  directory: string,
  manifest: Record<string, unknown>,
): void {
  const metadataPath = join(directory, ARTIFACT_METADATA_FILE);
  if (!existsSync(metadataPath)) return;

  let value: unknown;
  try {
    value = readBoundedJson(metadataPath, 8 * 1024 * 1024);
  } catch {
    throw new Error(`${ARTIFACT_METADATA_FILE} is not valid JSON`);
  }

  const result = validatePortableArtifactMetadata(value, String(manifest.id));
  if (!result.valid) throw new Error(`${ARTIFACT_METADATA_FILE}: ${result.errors.join("; ")}`);
}

/** A source tree can contain authoring dependencies and unbuilt sources.
 * The installed tree is published whole, so check even unlisted assets and
 * the ban on bundled node_modules. Neither path mutates the input tree. */
export function assertArtifactLayout(
  directory: string,
  manifest: Record<string, unknown>,
  tree: "source" | "installed",
) {
  resolveLayerSelectorPreview(directory, manifest);
  assertFrontendLayout(directory, manifest, tree);
  if (tree === "installed") assertNoShippedNodeModules(directory);
  assertBackendLayout(directory, manifest, tree);
  if (tree === "installed") assertInstallableAssets(directory);
}
