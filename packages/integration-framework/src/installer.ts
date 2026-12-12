import { extractIntegrationArtifactStream } from "./artifact-stream";
// Pure functions for installing, removing, validating, and bundling community
// integrations under `custom_integrations/`. The CLI (`pnpm openmapx
// integrations …`) and the operations agent's integration store
// (`apps/ops-agent/src/integration-store.ts`) both call into this module so
// they share one source of truth.
//
// Community install/package entry points accept a prebuilt backend bundle,
// migrations and assets, never unbundled source or native add-ons: the host
// never compiles installed code.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  constants as C,
  chmodSync,
  closeSync,
  cpSync,
  createReadStream,
  type Dirent,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { AnchoredDirectory } from "@openmapx/core/build-artifacts";
import { scanLicenses } from "@openmapx/core/licenses";
import {
  assertAllowedGitUrl,
  gitShallowClone,
  gitShallowCloneSnapshot,
  safeDownload,
} from "@openmapx/core/server";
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
import {
  type ArtifactMetadata,
  validateArtifactMetadata as validatePortableArtifactMetadata,
} from "@openmapx/extension-contracts/artifact";
import { componentIdSchema, isComponentId } from "@openmapx/extension-contracts/identifiers";
import {
  HOST_PLATFORM_VERSIONS,
  type IntegrationProtocols,
  integrationIncompatibility,
  PLATFORM_VERSION,
} from "@openmapx/extension-contracts/platform";
import z from "zod/v4";
import { createDeterministicTarGz, deterministicTarSize } from "./deterministic-tar";
import { validateManifest } from "./manifest";

/** Every integration this module installs, validates or packages is a community one. */
const COMMUNITY = { firstParty: false } as const;

export interface IntegrationSummary {
  id: string;
  name: string;
  version: string;
  quality: string;
  directory: string;
}

function customDir(rootDir: string): string {
  return join(rootDir, "custom_integrations");
}

// Installed files get these modes whatever the source, the archive or the
// umask declared. The operations agent trusts installed integrations by the
// digests it records, not by modes; fixed modes keep installs reproducible.
const INSTALLED_DIRECTORY_MODE = 0o755;
const INSTALLED_FILE_MODE = 0o644;
const MAX_AGENT_INTEGRATION_ID_LENGTH = 64;

/** Create `custom_integrations/` when it is missing; it must be a real directory. */
function prepareCustomDir(rootDir: string): void {
  const directory = customDir(rootDir);
  mkdirSync(directory, { recursive: true, mode: INSTALLED_DIRECTORY_MODE });
  if (!lstatSync(directory).isDirectory()) {
    throw new Error(`${directory} must be a directory, not a symbolic link or a file`);
  }
}

/** Refuse anything in a staged tree but directories and regular single-link files. */
function assertOnlyFilesAndDirectories(directory: string, root = directory): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const stats = lstatSync(path);
    if (stats.isDirectory()) {
      assertOnlyFilesAndDirectories(path, root);
    } else if (!stats.isFile() || stats.nlink !== 1) {
      throw new Error(
        `${relative(root, path).split(sep).join("/")} must be a regular file: integration artifacts may not contain links`,
      );
    }
  }
}

/** Give a staged tree the installed modes. Symbolic links are left as they are. */
function applyInstalledModes(directory: string): void {
  chmodSync(directory, INSTALLED_DIRECTORY_MODE);
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) applyInstalledModes(path);
    else if (entry.isFile()) chmodSync(path, INSTALLED_FILE_MODE);
  }
}

/**
 * Refuse a `manifest.json` the agent would not read: a symbolic link, a file
 * hard-linked to another, or one larger than the agent reads. Checked before
 * the manifest is parsed, since parsing would follow a link.
 */
function assertManifestFile(directory: string): void {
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
function assertAgentLoads(directory: string, id: string): void {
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

const STAGING_DIR_NAME = ".staging";
const DEFAULT_MAX_ARTIFACT_BYTES = 200 * 1024 * 1024;
const MAX_LAYER_SELECTOR_PREVIEW_BYTES = 64 * 1024;

function stagingDir(rootDir: string): string {
  return join(customDir(rootDir), STAGING_DIR_NAME);
}

function createStagePath(rootDir: string, prefix: string): string {
  prepareCustomDir(rootDir);
  const parent = stagingDir(rootDir);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  return join(parent, `${prefix}-${randomBytes(4).toString("hex")}`);
}

function builtInDir(rootDir: string): string {
  return join(rootDir, "integrations");
}

/**
 * Reject ids that aren't safe to use as a directory name or to embed in
 * generated source code. Defense-in-depth on top of the manifest schema; the
 * manifest validator already enforces this regex, but install/remove/build are
 * also reachable from the CLI with an arbitrary user-supplied id, so we
 * re-check before any path concatenation.
 */
function assertSafeId(id: string): void {
  if (!isComponentId(id)) {
    throw new Error(
      `Invalid integration id "${id}" — use at most 48 lowercase letters, digits and single hyphens, starting and ending with a letter or digit`,
    );
  }
}

/** Resolve the install target and verify it stays under `customDir`. */
function resolveInstallTarget(rootDir: string, id: string): string {
  assertSafeId(id);
  const base = resolve(customDir(rootDir));
  const target = resolve(join(base, id));
  if (!target.startsWith(`${base}/`) && target !== base) {
    // Unreachable given the slug regex, but keep as a defensive guard.
    throw new Error(`Resolved install target ${target} escapes ${base}`);
  }
  return target;
}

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
function readManifest(directory: string): Record<string, unknown> | null {
  const manifestPath = join(directory, "manifest.json");
  if (!existsSync(manifestPath)) return null;
  try {
    return readBoundedJson(manifestPath, 1024 * 1024) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function builtInIntegrationIds(rootDir: string): Set<string> {
  const ids = new Set<string>();
  let entries: Dirent<string>[];
  try {
    entries = readdirSync(builtInDir(rootDir), { withFileTypes: true });
  } catch {
    return ids;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const manifest = readManifest(join(builtInDir(rootDir), entry.name));
    if (isComponentId(manifest?.id)) {
      ids.add(manifest.id);
    }
  }
  return ids;
}

function assertDoesNotShadowBuiltIn(source: ReadonlySet<string> | string, id: string): void {
  const builtInIds = typeof source === "string" ? builtInIntegrationIds(source) : source;
  if (builtInIds.has(id)) {
    throw new Error(
      `Built-in integration id "${id}" is reserved and cannot be installed as a community integration`,
    );
  }
}

function summarise(directory: string): IntegrationSummary | null {
  const manifest = readManifest(directory);
  if (!manifest || typeof manifest.id !== "string") return null;
  return {
    id: manifest.id,
    name: typeof manifest.name === "string" ? manifest.name : manifest.id,
    version: typeof manifest.version === "string" ? manifest.version : "?",
    quality: typeof manifest.quality === "string" ? manifest.quality : "community",
    directory,
  };
}

export interface ListOptions {
  rootDir: string;
  includeBuiltIn?: boolean;
}

export function listIntegrations(opts: ListOptions): IntegrationSummary[] {
  const dirs: string[] = [];
  if (opts.includeBuiltIn && existsSync(builtInDir(opts.rootDir))) {
    dirs.push(builtInDir(opts.rootDir));
  }
  if (existsSync(customDir(opts.rootDir))) {
    dirs.push(customDir(opts.rootDir));
  }
  const out: IntegrationSummary[] = [];
  for (const baseDir of dirs) {
    for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith("_") || entry.name.startsWith(".")) continue;
      const summary = summarise(join(baseDir, entry.name));
      if (summary) out.push(summary);
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

export interface ValidateResult {
  id: string;
  valid: boolean;
  errors: string[];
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

export function validateIntegrationDirectory(directory: string): ValidateResult {
  const manifest = readManifest(directory);
  if (!manifest) {
    return { id: directory, valid: false, errors: ["manifest.json missing or invalid JSON"] };
  }
  const result = validateManifest(manifest, COMMUNITY);
  const errors = [...result.errors];
  if (result.valid) {
    try {
      assertTrustedConfigurationSchema(
        manifest.configSchema as Record<string, unknown> | undefined,
      );
      resolveLayerSelectorPreview(directory, manifest);
    } catch (error) {
      errors.push((error as Error).message);
    }
  }
  return {
    id: typeof manifest.id === "string" ? manifest.id : directory,
    valid: result.valid && errors.length === 0,
    errors,
  };
}

export interface InstallOptions {
  rootDir: string;
  /**
   * For `sourceKind: "source"`: `github:user/repo`, an https Git URL, or an
   * absolute/relative local path. For `sourceKind: "artifact"`: an https URL
   * to a `.tar.gz` artifact, or a local `.tar.gz` path when local sources are
   * allowed.
   */
  source: string;
  /**
   * `source` clones/copies a working directory. `artifact` extracts an
   * OpenMapX community-integration release tarball used by the admin Store.
   * Both paths publish the tree as it is, so a working directory must hold
   * the built layout, never unbundled backend source.
   */
  sourceKind?: "source" | "artifact";
  ref?: string;
  artifactSha256?: string;
  maxArtifactBytes?: number;
  /**
   * Whether to allow installing from a local filesystem path or local
   * `.tar.gz`. Defaults to `true`. Set to `false` for admin-facing endpoints
   * (the admin Store), where arbitrary local paths are out-of-scope.
   */
  allowLocalSources?: boolean;
  /** Stream-style line callback for log output (stdout + stderr). */
  onLog?: (line: string, stream: "stdout" | "stderr") => void;
  signal?: AbortSignal;
  expectedId?: string;
  beforePublish?: (receipt: IntegrationPublicationReceipt) => void;
}

export interface InstallResult {
  id: string;
  directory: string;
  replaced: boolean;
}

// Matches anything that *looks like* a URL scheme (e.g. `https://`, `http://`,
// `ssh://`, `git@github.com:`). If it matches, we treat the source as a Git
// URL attempt and route it through the allowlist — even non-https schemes —
// so the user gets a precise error rather than "this isn't a local directory".
const URL_SCHEME_REGEX = /^([a-z][a-z0-9+.-]*:\/\/|git@)/i;

function resolveGitUrl(source: string): string | null {
  if (source.startsWith("github:")) {
    return `https://github.com/${source.slice("github:".length)}.git`;
  }
  if (URL_SCHEME_REGEX.test(source)) {
    return source.endsWith("/") ? source.slice(0, -1) : source;
  }
  return null;
}

export async function installIntegration(opts: InstallOptions): Promise<InstallResult> {
  prepareCustomDir(opts.rootDir);

  const allowLocal = opts.allowLocalSources ?? true;
  const sourceKind = opts.sourceKind ?? "source";
  const gitUrl = sourceKind === "source" ? resolveGitUrl(opts.source) : null;

  // Validate the source before doing any work. assertAllowedGitUrl throws on
  // non-https URLs and off-allowlist hosts; local paths are gated by the
  // caller-supplied flag.
  if (sourceKind === "artifact") {
    if (URL_SCHEME_REGEX.test(opts.source)) {
      const parsed = new URL(opts.source);
      if (parsed.protocol !== "https:") {
        throw new Error(`Only https:// artifact URLs are supported (got ${parsed.protocol})`);
      }
      if (!opts.artifactSha256) {
        throw new Error("Remote integration artifacts require an expected SHA-256 digest");
      }
    } else if (!allowLocal) {
      throw new Error("Local artifact paths are not allowed in this context.");
    } else if (!existsSync(opts.source) || !statSync(opts.source).isFile()) {
      throw new Error(`Artifact '${opts.source}' is not an existing .tar.gz file`);
    }
  } else if (gitUrl) {
    assertAllowedGitUrl(gitUrl);
  } else if (!allowLocal) {
    throw new Error(
      `Source '${opts.source}' is not a github:<user>/<repo> spec or an https Git URL. Local paths are not allowed in this context.`,
    );
  }

  // Stage inside custom_integrations so the final rename stays on the same
  // filesystem as the install target (renameSync is only atomic within a
  // single filesystem).
  let stage: string,
    archiveSha256: string | null = null;
  if (sourceKind === "artifact") {
    const artifact = await stageArtifactSource(opts);
    stage = artifact.directory;
    archiveSha256 = artifact.archiveSha256;
  } else if (gitUrl) {
    stage = await gitShallowClone({
      url: gitUrl,
      ref: opts.ref,
      targetDir: createStagePath(opts.rootDir, "git"),
      signal: opts.signal,
      onLog: opts.onLog,
    });
  } else {
    if (!existsSync(opts.source) || !statSync(opts.source).isDirectory()) {
      throw new Error(
        `Source '${opts.source}' is neither a github:<user>/<repo> spec, an https Git URL, nor an existing local directory`,
      );
    }
    stage = stageLocalSource(opts.rootDir, opts.source);
  }

  return installStagedIntegration(opts, stage, archiveSha256);
}

type LocalArtifactInstallOptions = Omit<InstallOptions, "sourceKind" | "allowLocalSources" | "ref">;

/** Local-artifact admission without remote acquisition code in consumers' bundles. */
export async function installLocalIntegrationArtifact(
  opts: LocalArtifactInstallOptions,
): Promise<InstallResult> {
  if (
    URL_SCHEME_REGEX.test(opts.source) ||
    !existsSync(opts.source) ||
    !statSync(opts.source).isFile()
  ) {
    throw new Error("Artifact must be an existing local .tar.gz file");
  }
  const artifact = await stageLocalArtifactSource(opts);
  return installStagedIntegration(
    { ...opts, sourceKind: "artifact" },
    artifact.directory,
    artifact.archiveSha256,
  );
}

async function installStagedIntegration(
  opts: InstallOptions,
  stage: string,
  archiveSha256: string | null,
): Promise<InstallResult> {
  try {
    const { id, manifest } = validateStagedIntegration(stage, {
      builtInIds: builtInIntegrationIds(opts.rootDir),
      artifact: opts.sourceKind === "artifact",
      allowLinks: true,
    });

    // The schema regex already enforces the slug shape, but resolveInstallTarget
    // (via assertSafeId) gives a single point of defense if the schema ever
    // loosens AND verifies the resolved path stays under custom_integrations/.
    const target = resolveInstallTarget(opts.rootDir, id);
    assertNoShippedNodeModules(stage);
    if (opts.sourceKind === "artifact") {
      validateArtifactMetadata(stage, manifest);
    }
    if (opts.expectedId !== undefined && opts.expectedId !== id)
      throw Error(`Integration artifact declares ${id}, expected ${opts.expectedId}`);
    const signal = opts.signal ?? new AbortController().signal;
    const context = createIntegrationArtifactPreparation({ rootDir: opts.rootDir });
    const state = preparationState(context),
      workspace = checkedWorkspace(state);
    try {
      renameSync(stage, workspace.name("content"));
      privatizeIntegrationDirectory(workspace.name("content"), signal);
      state.phase = "preparing";
      const prepared = finishIntegrationPreparation(context, archiveSha256, signal);
      const previous = inspectInstalledIntegrationFingerprint({
        rootDir: opts.rootDir,
        id,
        signal,
      });
      const publication = await publishPreparedIntegration(prepared, {
        transactionId: randomUUID(),
        expectedPreviousContentDigest: previous?.contentDigest ?? null,
        expectedPreviousIdentity: previous?.identity ?? null,
        signal,
        beforePublish: opts.beforePublish,
      });
      // Publication is the CLI commit point; finish only its already-owned
      // cleanup even if cancellation arrives after the directory swap.
      await settleIntegrationPublication(publication, "commit", new AbortController().signal);
      // This direct install returns no retained publication handle. Its exact
      // committed workspace can retire; API purpose journals retain theirs.
      normalizeCompletedCliInstallation(publication);
      retireCompletedCliPreparation(context);
      return { id, directory: target, replaced: previous !== null };
    } catch (error) {
      if (state.phase !== "published") discardIntegrationPreparation(context);
      throw error;
    } finally {
      workspace.close();
    }
  } catch (err) {
    rmSync(stage, { recursive: true, force: true });
    throw err;
  }
}

export interface StagedIntegrationOptions {
  /** Ids an installed integration may not take: the built-in integrations. */
  builtInIds: ReadonlySet<string>;
  /** Whether the tree came from a release artifact, whose metadata is checked. */
  artifact: boolean;
  /** Keep internal symbolic links and hard links (local development installs). */
  allowLinks?: boolean;
}

/**
 * Every check an installed integration must pass, run on a staged tree before
 * it replaces anything: the manifest, its protocol and id, the code it may
 * ship, artifact metadata, and what the operations agent's loader requires.
 * Gives the tree the installed modes on the way.
 */
export function validateStagedIntegration(
  stage: string,
  options: StagedIntegrationOptions,
): { id: string; manifest: Record<string, unknown> } {
  assertManifestFile(stage);
  const manifest = readManifest(stage);
  if (!manifest || typeof manifest.id !== "string") {
    throw new Error("Source has no manifest.json with a string `id` at its root");
  }
  const validation = validateManifest(manifest, COMMUNITY);
  if (!validation.valid) {
    throw new Error(`Manifest validation failed:\n  - ${validation.errors.join("\n  - ")}`);
  }
  assertCompatibleManifestProtocol(manifest);
  const id = manifest.id;
  assertSafeId(id);
  assertDoesNotShadowBuiltIn(options.builtInIds, id);
  resolveLayerSelectorPreview(stage, manifest);
  assertInstallableFrontend(stage, manifest);
  assertNoShippedNodeModules(stage);
  assertInstallableBackend(stage, manifest);
  assertInstallableAssets(stage);
  if (options.artifact) validateArtifactMetadata(stage, manifest);
  if (!options.allowLinks) assertOnlyFilesAndDirectories(stage);
  applyInstalledModes(stage);
  assertAgentLoads(stage, id);
  return { id, manifest };
}

/**
 * Extract an integration archive into `extractRoot` (which must not exist)
 * through the bounded artifact reader an install uses: regular files and
 * directories only, with the archive and its expanded contents each at most
 * `maxBytes`. An archive whose only entry is a directory holding
 * `manifest.json` is unwrapped to `promoted`. Returns the directory that holds
 * the integration and the archive's SHA-256.
 */
export async function extractIntegrationArchive(options: {
  archivePath: string;
  extractRoot: string;
  promoted: string;
  maxBytes?: number;
  expectedSha256?: string;
  signal: AbortSignal;
}): Promise<{ directory: string; archiveSha256: string }> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
  assertArtifactFileSize(options.archivePath, maxBytes);
  mkdirSync(options.extractRoot, { mode: 0o700 });
  try {
    const { archiveSha256 } = await extractIntegrationArtifactStream({
      source: createReadStream(options.archivePath, { highWaterMark: 64 * 1024 }),
      destination: options.extractRoot,
      expectedSha256: options.expectedSha256,
      maxArtifactBytes: maxBytes,
      maxExpandedBytes: maxBytes,
      signal: options.signal,
    });
    return {
      directory: normalizeExtractedArtifactRoot(options.extractRoot, options.promoted),
      archiveSha256,
    };
  } catch (error) {
    rmSync(options.extractRoot, { recursive: true, force: true });
    throw error;
  }
}

function stageLocalSource(rootDir: string, source: string): string {
  const stage = createStagePath(rootDir, "source");
  cpSync(source, stage, { recursive: true });
  rmSync(join(stage, ".git"), { recursive: true, force: true });
  return stage;
}

async function stageArtifactSource(
  opts: InstallOptions,
): Promise<{ directory: string; archiveSha256: string }> {
  if (!URL_SCHEME_REGEX.test(opts.source)) return stageLocalArtifactSource(opts);
  const token = randomBytes(4).toString("hex");
  const parent = stagingDir(opts.rootDir);
  const maxArtifactBytes = opts.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
  prepareCustomDir(opts.rootDir);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const archivePath = join(parent, `artifact-${token}.tar.gz`);

  try {
    await safeDownload({
      url: new URL(opts.source),
      destination: archivePath,
      maxBytes: maxArtifactBytes,
      timeoutMs: 5 * 60_000,
      allowedContentTypes: [],
      credentialPolicy: "none",
      headers: { "User-Agent": "Open-MapX-integration-installer" },
    });
    return await stageLocalArtifactSource({ ...opts, source: archivePath });
  } finally {
    rmSync(archivePath, { force: true });
  }
}

async function stageLocalArtifactSource(
  opts: LocalArtifactInstallOptions,
): Promise<{ directory: string; archiveSha256: string }> {
  const token = randomBytes(4).toString("hex");
  const parent = stagingDir(opts.rootDir);
  prepareCustomDir(opts.rootDir);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  return extractIntegrationArchive({
    archivePath: opts.source,
    extractRoot: join(parent, `artifact-${token}`),
    promoted: join(parent, `source-${token}`),
    maxBytes: opts.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES,
    expectedSha256: opts.artifactSha256,
    signal: opts.signal ?? new AbortController().signal,
  });
}

function assertArtifactFileSize(path: string, maxBytes: number): void {
  const size = statSync(path).size;
  if (size > maxBytes) {
    throw new Error(`Artifact size ${size} exceeds max ${maxBytes} bytes`);
  }
}

function normalizeExtractedArtifactRoot(extractRoot: string, promoted: string): string {
  if (existsSync(join(extractRoot, "manifest.json"))) return extractRoot;

  const entries = readdirSync(extractRoot, { withFileTypes: true }).filter(
    (entry) => !entry.name.startsWith("."),
  );
  const [onlyEntry, ...otherEntries] = entries;
  if (onlyEntry?.isDirectory() && otherEntries.length === 0) {
    const nested = join(extractRoot, onlyEntry.name);
    if (existsSync(join(nested, "manifest.json"))) {
      renameSync(nested, promoted);
      rmSync(extractRoot, { recursive: true, force: true });
      return promoted;
    }
  }

  return extractRoot;
}

declare const preparationBrand: unique symbol;
declare const preparedBrand: unique symbol;
export type IntegrationArtifactPreparationContext = { readonly [preparationBrand]: true };
export type PreparedIntegrationArtifact = Readonly<{
  preparationId: string;
  id: string;
  version: string;
  contentDigest: string;
  archiveSha256: string | null;
  bytes: number;
  [preparedBrand]: true;
}>;
const inodeSchema = z.strictObject({
  dev: z.string().regex(/^[0-9]{1,32}$/),
  ino: z.string().regex(/^[0-9]{1,32}$/),
});
const preparationReceiptSchema = z.strictObject({
  version: z.literal(1),
  preparationId: z.uuid(),
  id: componentIdSchema,
  integrationVersion: z.string().min(1).max(128),
  contentDigest: z.string().regex(/^[a-f0-9]{64}$/),
  archiveSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
  bytes: z.number().int().safe().nonnegative().max(DEFAULT_MAX_ARTIFACT_BYTES),
  workspace: inodeSchema,
  content: inodeSchema,
});
export type IntegrationPreparationReceipt = z.infer<typeof preparationReceiptSchema>;
interface PreparationState {
  rootDir: string;
  preparationId: string;
  workspace: { dev: string; ino: string };
  phase: "empty" | "preparing" | "prepared" | "published" | "discarded";
  receipt?: IntegrationPreparationReceipt;
  journal?: IntegrationPublicationJournal;
  manifest?: Record<string, unknown>;
}
const preparations = new WeakMap<IntegrationArtifactPreparationContext, PreparationState>();
const preparedHandles = new WeakMap<
  PreparedIntegrationArtifact,
  IntegrationArtifactPreparationContext
>();
function preparationState(context: IntegrationArtifactPreparationContext): PreparationState {
  const state = preparations.get(context);
  if (!state) throw Error("Unverified integration preparation context");
  return state;
}
/** Server-local descriptor ownership; this path never crosses an HTTP contract. */
export function describeIntegrationPreparationRoot(
  context: IntegrationArtifactPreparationContext,
): string {
  const state = preparationState(context);
  const workspace = checkedWorkspace(state);
  workspace.close();
  return state.rootDir;
}
function workspacePath(state: PreparationState): string {
  return join(stagingDir(state.rootDir), `preparation-${state.preparationId}`);
}

function checkedWorkspace(state: PreparationState): AnchoredDirectory {
  const directory = new AnchoredDirectory(workspacePath(state), undefined, true);
  if (
    String(directory.stat.dev) !== state.workspace.dev ||
    String(directory.stat.ino) !== state.workspace.ino
  ) {
    directory.close();
    throw Error("Integration preparation directory changed");
  }
  return directory;
}
export function createIntegrationArtifactPreparation(options: {
  rootDir: string;
}): IntegrationArtifactPreparationContext {
  const rootDir = resolve(options.rootDir);
  prepareCustomDir(rootDir);
  const root = new AnchoredDirectory(customDir(rootDir));
  let staging: AnchoredDirectory | undefined, workspace: AnchoredDirectory | undefined;
  try {
    staging = root.directory(STAGING_DIR_NAME, true, false);
    const preparationId = randomUUID();
    workspace = staging.directory(`preparation-${preparationId}`, true, true);
    const context = Object.freeze({}) as IntegrationArtifactPreparationContext;
    preparations.set(context, {
      rootDir,
      preparationId,
      workspace: { dev: String(workspace.stat.dev), ino: String(workspace.stat.ino) },
      phase: "empty",
    });
    return context;
  } finally {
    workspace?.close();
    staging?.close();
    root.close();
  }
}
function validatePreparedIntegration(directory: string, rootDir: string): Record<string, unknown> {
  const manifest = validateIntegrationContents(directory, rootDir);
  assertCompatibleManifestProtocol(manifest);
  return manifest;
}

// Inventory and removal must still work when a rollback disables an installed integration.
function validateIntegrationContents(directory: string, rootDir: string): Record<string, unknown> {
  assertManifestFile(directory);
  const manifest = readManifest(directory);
  if (!manifest || typeof manifest.id !== "string")
    throw Error("Source has no manifest.json with a string id");
  const validation = validateManifest(manifest, COMMUNITY);
  if (!validation.valid) throw Error(`Manifest validation failed: ${validation.errors.join("; ")}`);
  assertSafeId(manifest.id);
  assertDoesNotShadowBuiltIn(rootDir, manifest.id);
  resolveLayerSelectorPreview(directory, manifest);
  assertInstallableFrontend(directory, manifest);
  assertNoShippedNodeModules(directory);
  assertInstallableBackend(directory, manifest);
  assertInstallableAssets(directory);
  validateArtifactMetadata(directory, manifest);
  assertAgentLoads(directory, manifest.id);
  return manifest;
}
function fingerprintPreparedDirectory(
  directory: string,
  signal: AbortSignal,
  strict = true,
): { contentDigest: string; bytes: number } {
  const root = new AnchoredDirectory(directory, undefined, strict);
  const hash = createHash("sha256");
  let bytes = 0,
    count = 0;
  const walk = (parent: AnchoredDirectory, prefix: string) => {
    for (const name of parent.listBounded(4096).sort()) {
      signal.throwIfAborted();
      if (++count > 4096) throw Error("Integration preparation entry limit exceeded");
      const path = prefix ? `${prefix}/${name}` : name;
      const stat = lstatSync(parent.name(name), { bigint: true });
      if (stat.isDirectory()) {
        const child = parent.directory(name, false, strict);
        try {
          hash.update(JSON.stringify(["directory", path]));
          walk(child, path);
        } finally {
          child.close();
        }
      } else {
        if (
          !stat.isFile() ||
          stat.nlink !== 1n ||
          stat.uid !== BigInt(process.getuid?.() ?? -1) ||
          (stat.mode & BigInt(strict ? 0o077 : 0o022)) !== 0n
        )
          throw Error("Unsafe integration preparation member");
        bytes += Number(stat.size);
        if (!Number.isSafeInteger(bytes) || bytes > DEFAULT_MAX_ARTIFACT_BYTES)
          throw Error("Integration preparation exceeds 200 MiB");
        const fd = openSync(parent.name(name), C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
        try {
          const before = fstatSync(fd, { bigint: true });
          const fileHash = createHash("sha256"),
            buffer = Buffer.alloc(64 * 1024);
          for (;;) {
            signal.throwIfAborted();
            const n = readSync(fd, buffer);
            if (!n) break;
            fileHash.update(buffer.subarray(0, n));
          }
          const after = fstatSync(fd, { bigint: true }),
            current = parent.fileIdentity(name, strict);
          if (
            before.dev !== stat.dev ||
            before.ino !== stat.ino ||
            before.size !== stat.size ||
            before.size !== after.size ||
            before.mtimeNs !== after.mtimeNs ||
            before.ctimeNs !== after.ctimeNs ||
            String(after.dev) !== current.dev ||
            String(after.ino) !== current.ino
          )
            throw Error("Integration preparation changed during fingerprinting");
          hash.update(JSON.stringify(["file", path, Number(before.size), fileHash.digest("hex")]));
        } finally {
          closeSync(fd);
        }
      }
    }
    parent.check();
  };
  try {
    walk(root, "");
    return { contentDigest: hash.digest("hex"), bytes };
  } finally {
    root.close();
  }
}
function preparedHandle(
  context: IntegrationArtifactPreparationContext,
  receipt: IntegrationPreparationReceipt,
): PreparedIntegrationArtifact {
  const prepared = Object.freeze({
    preparationId: receipt.preparationId,
    id: receipt.id,
    version: receipt.integrationVersion,
    contentDigest: receipt.contentDigest,
    archiveSha256: receipt.archiveSha256,
    bytes: receipt.bytes,
  }) as PreparedIntegrationArtifact;
  preparedHandles.set(prepared, context);
  return prepared;
}
export async function prepareIntegrationArtifact(
  input: {
    source: AsyncIterable<Uint8Array>;
    expectedSha256: string;
    maxArtifactBytes: number;
    maxExpandedBytes: number;
    signal: AbortSignal;
  },
  context: IntegrationArtifactPreparationContext,
): Promise<PreparedIntegrationArtifact> {
  const state = preparationState(context);
  if (state.phase !== "empty") throw Error("Integration preparation already used");
  if (
    !/^[a-f0-9]{64}$/.test(input.expectedSha256) ||
    !Number.isSafeInteger(input.maxArtifactBytes) ||
    input.maxArtifactBytes <= 0 ||
    input.maxArtifactBytes > DEFAULT_MAX_ARTIFACT_BYTES ||
    !Number.isSafeInteger(input.maxExpandedBytes) ||
    input.maxExpandedBytes <= 0 ||
    input.maxExpandedBytes > DEFAULT_MAX_ARTIFACT_BYTES
  )
    throw Error("Invalid integration preparation limits");
  const workspace = checkedWorkspace(state);
  state.phase = "preparing";
  try {
    const payload = workspace.directory("payload", true, true);
    payload.close();
    const output = await extractIntegrationArtifactStream({
      source: input.source,
      destination: join(workspacePath(state), "payload"),
      expectedSha256: input.expectedSha256,
      maxArtifactBytes: input.maxArtifactBytes,
      maxExpandedBytes: input.maxExpandedBytes,
      signal: input.signal,
    });
    workspace.check();
    const content = join(workspacePath(state), "content");
    const normalized = normalizeExtractedArtifactRoot(
      join(workspacePath(state), "payload"),
      content,
    );
    if (normalized !== content) renameSync(normalized, content);
    return finishIntegrationPreparation(context, output.archiveSha256, input.signal);
  } catch (error) {
    discardIntegrationPreparation(context);
    throw error;
  } finally {
    workspace.close();
  }
}
/** HTTPS/redirect/public-network checks and byte cap are enforced by the shared downloader. */
export async function prepareRemoteIntegrationArtifact(
  input: { url: string; sha256: string; signal: AbortSignal },
  context: IntegrationArtifactPreparationContext,
): Promise<PreparedIntegrationArtifact> {
  const state = preparationState(context);
  if (state.phase !== "empty") throw Error("Integration preparation already used");
  const workspace = checkedWorkspace(state);
  try {
    const file = workspace.name("download.tar.gz");
    await safeDownload({
      url: new URL(input.url),
      destination: file,
      maxBytes: DEFAULT_MAX_ARTIFACT_BYTES,
      timeoutMs: 5 * 60000,
      allowedContentTypes: [],
      credentialPolicy: "none",
      signal: input.signal,
    });
    const source = createReadStream(file, { highWaterMark: 64 * 1024, signal: input.signal });
    try {
      return await prepareIntegrationArtifact(
        {
          source,
          expectedSha256: input.sha256,
          maxArtifactBytes: DEFAULT_MAX_ARTIFACT_BYTES,
          maxExpandedBytes: DEFAULT_MAX_ARTIFACT_BYTES,
          signal: input.signal,
        },
        context,
      );
    } finally {
      source.destroy();
    }
  } finally {
    workspace.close();
  }
}
function finishIntegrationPreparation(
  context: IntegrationArtifactPreparationContext,
  archiveSha256: string | null,
  signal: AbortSignal,
): PreparedIntegrationArtifact {
  const state = preparationState(context);
  const workspace = checkedWorkspace(state);
  try {
    const content = join(workspacePath(state), "content");
    const manifest = validatePreparedIntegration(content, state.rootDir);
    const proof = fingerprintPreparedDirectory(content, signal);
    const directory = workspace.directory("content", false, true);
    try {
      const receipt = preparationReceiptSchema.parse({
        version: 1,
        preparationId: state.preparationId,
        id: manifest.id,
        integrationVersion: manifest.version,
        contentDigest: proof.contentDigest,
        archiveSha256,
        bytes: proof.bytes,
        workspace: state.workspace,
        content: { dev: String(directory.stat.dev), ino: String(directory.stat.ino) },
      });
      state.receipt = receipt;
      state.manifest = structuredClone(manifest);
      state.phase = "prepared";
      return preparedHandle(context, receipt);
    } finally {
      directory.close();
    }
  } finally {
    workspace.close();
  }
}
function privatizeIntegrationDirectory(root: string, signal: AbortSignal): void {
  let entries = 0,
    bytes = 0;
  const walk = (directory: string) => {
    signal.throwIfAborted();
    const stat = lstatSync(directory, { bigint: true });
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      stat.uid !== BigInt(process.getuid?.() ?? -1)
    )
      throw Error("Unsafe integration preparation directory");
    chmodSync(directory, 0o700);
    for (const name of readdirSync(directory)) {
      if (++entries > 4096) throw Error("Integration preparation entry limit exceeded");
      const path = join(directory, name),
        member = lstatSync(path, { bigint: true });
      if (member.isDirectory()) walk(path);
      else if (
        member.isFile() &&
        member.nlink === 1n &&
        member.uid === BigInt(process.getuid?.() ?? -1)
      ) {
        bytes += Number(member.size);
        if (!Number.isSafeInteger(bytes) || bytes > DEFAULT_MAX_ARTIFACT_BYTES)
          throw Error("Integration source exceeds 200 MiB");
        chmodSync(path, 0o600);
      } else throw Error("Integration source contains a link or unsupported entry");
    }
  };
  walk(root);
}

/** Resolve a bounded allowlisted repository exactly once, retaining its immutable commit. */
export async function prepareIntegrationSource(
  input: { repository: string; ref?: string; signal: AbortSignal },
  context: IntegrationArtifactPreparationContext,
): Promise<{ prepared: PreparedIntegrationArtifact; repository: string; commit: string }> {
  const state = preparationState(context);
  if (state.phase !== "empty") throw Error("Integration preparation already used");
  state.phase = "preparing";
  const workspace = checkedWorkspace(state);
  try {
    const snapshot = await gitShallowCloneSnapshot({
      url: input.repository,
      ref: input.ref,
      targetDir: workspace.name("content"),
      signal: input.signal,
    });
    if (!/^[a-f0-9]{40}$/.test(snapshot.commit)) throw Error("Invalid resolved integration commit");
    privatizeIntegrationDirectory(workspace.name("content"), input.signal);
    const prepared = finishIntegrationPreparation(context, null, input.signal);
    return { prepared, repository: snapshot.canonicalUrl, commit: snapshot.commit };
  } catch (error) {
    discardIntegrationPreparation(context);
    throw error;
  } finally {
    workspace.close();
  }
}

export function describePreparedIntegration(
  prepared: PreparedIntegrationArtifact,
): IntegrationPreparationReceipt {
  const context = preparedHandles.get(prepared);
  if (!context) throw Error("Unverified prepared integration");
  const state = preparationState(context);
  if (state.phase !== "prepared" || !state.receipt)
    throw Error("Integration preparation is not available");
  return structuredClone(state.receipt);
}
export async function restorePreparedIntegration(options: {
  rootDir: string;
  receipt: unknown;
  signal: AbortSignal;
}): Promise<PreparedIntegrationArtifact> {
  const receipt = preparationReceiptSchema.parse(options.receipt);
  const state: PreparationState = {
    rootDir: resolve(options.rootDir),
    preparationId: receipt.preparationId,
    workspace: receipt.workspace,
    phase: "prepared",
    receipt,
  };
  const directory = checkedWorkspace(state);
  try {
    const content = directory.directory("content", false, true);
    try {
      if (
        String(content.stat.dev) !== receipt.content.dev ||
        String(content.stat.ino) !== receipt.content.ino
      )
        throw Error("Prepared integration content directory changed");
    } finally {
      content.close();
    }
    const path = join(workspacePath(state), "content");
    const proof = fingerprintPreparedDirectory(path, options.signal);
    if (proof.contentDigest !== receipt.contentDigest || proof.bytes !== receipt.bytes)
      throw Error("Prepared integration content changed");
    const manifest = validatePreparedIntegration(path, state.rootDir);
    if (manifest.id !== receipt.id || manifest.version !== receipt.integrationVersion)
      throw Error("Prepared integration manifest changed");
    state.manifest = structuredClone(manifest);
    const context = Object.freeze({}) as IntegrationArtifactPreparationContext;
    preparations.set(context, state);
    return preparedHandle(context, receipt);
  } finally {
    directory.close();
  }
}
/** Only direct CLI installs expose the readable installed modes.
 * Retained API publications keep their private preparation modes. */
function normalizeCompletedCliInstallation(handle: IntegrationPublication): void {
  const publication = publicationState(handle),
    state = preparationState(publication.context);
  const receipt = loadPublication(publication);
  if (state.journal || receipt.outcome !== "committed")
    throw Error("Committed local CLI publication required");
  requirePublishedTarget(publication, new AbortController().signal);
  const directory = new AnchoredDirectory(
    resolveInstallTarget(state.rootDir, receipt.integrationId),
  );
  let count = 0;
  const walk = (parent: AnchoredDirectory) => {
    parent.check();
    fchmodSync(parent.fd, INSTALLED_DIRECTORY_MODE);
    for (const name of parent.listBounded(4096)) {
      if (++count > 4096) throw Error("Installed integration entry limit exceeded");
      const path = parent.name(name),
        before = lstatSync(path, { bigint: true });
      if (before.isDirectory()) {
        const child = parent.directory(name);
        try {
          walk(child);
        } finally {
          child.close();
        }
      } else {
        const fd = openSync(path, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
        try {
          const opened = fstatSync(fd, { bigint: true });
          if (
            !opened.isFile() ||
            opened.nlink !== 1n ||
            opened.uid !== BigInt(process.getuid?.() ?? -1) ||
            opened.dev !== before.dev ||
            opened.ino !== before.ino ||
            (opened.mode & 0o022n) !== 0n
          )
            throw Error("Installed integration file changed");
          fchmodSync(fd, INSTALLED_FILE_MODE);
          const actual = parent.fileIdentity(name, false);
          if (actual.dev !== String(opened.dev) || actual.ino !== String(opened.ino))
            throw Error("Installed integration file replaced");
        } finally {
          closeSync(fd);
        }
      }
    }
    parent.check();
  };
  try {
    if (
      !sameDirectory(
        { dev: String(directory.stat.dev), ino: String(directory.stat.ino) },
        receipt.preparation.content,
      )
    )
      throw Error("Installed CLI directory changed");
    walk(directory);
    requirePublishedTarget(publication, new AbortController().signal);
  } finally {
    directory.close();
  }
}

function retireCompletedCliPreparation(context: IntegrationArtifactPreparationContext): void {
  const state = preparationState(context);
  if (
    state.journal ||
    state.phase !== "published" ||
    readPublicationRecord(state).outcome !== "committed"
  )
    throw Error("Committed local CLI preparation required");
  const workspace = checkedWorkspace(state);
  const root = new AnchoredDirectory(customDir(state.rootDir));
  let parent: AnchoredDirectory | undefined;
  try {
    if (JSON.stringify(workspace.listBounded(2)) !== '["publication.json"]')
      throw Error("Unexpected committed CLI preparation contents");
    workspace.removeFile("publication.json");
    parent = root.directory(STAGING_DIR_NAME);
    parent.removeDirectory(`preparation-${state.preparationId}`, state.workspace);
    state.phase = "discarded";
  } finally {
    parent?.close();
    root.close();
    workspace.close();
  }
}

export function discardIntegrationPreparation(
  context: IntegrationArtifactPreparationContext,
): void {
  const state = preparationState(context);
  if (state.phase === "discarded") return;
  if (state.phase === "published")
    throw Error("Published integration requires transaction settlement");
  const directory = checkedWorkspace(state);
  try {
    directory.check();
    rmSync(workspacePath(state), { recursive: true, force: false });
    state.phase = "discarded";
  } finally {
    directory.close();
  }
}

declare const componentLockBrand: unique symbol;
export type IntegrationComponentLock = { readonly [componentLockBrand]: true };
interface ComponentLockState {
  rootDir: string;
  id: string;
  transactionId: string;
  identity: { dev: string; ino: string };
}
const componentLocks = new WeakMap<IntegrationComponentLock, ComponentLockState>();
function componentLockDirectory(state: ComponentLockState): {
  root: AnchoredDirectory;
  locks: AnchoredDirectory;
  directory: AnchoredDirectory;
} {
  const root = new AnchoredDirectory(customDir(state.rootDir));
  let locks: AnchoredDirectory | undefined, directory: AnchoredDirectory | undefined;
  try {
    locks = root.directory(".installation-locks", false, true);
    directory = locks.directory(state.id, false, true);
    const owner = z
      .strictObject({ version: z.literal(1), transactionId: z.uuid() })
      .parse(JSON.parse(directory.read("owner.json", 2048).toString("utf8")));
    if (
      owner.transactionId !== state.transactionId ||
      String(directory.stat.dev) !== state.identity.dev ||
      String(directory.stat.ino) !== state.identity.ino ||
      directory.listBounded(2).length !== 1
    )
      throw Error("Integration component lock ownership changed");
    return { root, locks, directory };
  } catch (error) {
    directory?.close();
    locks?.close();
    root.close();
    throw error;
  }
}
export function acquireIntegrationComponentLock(options: {
  rootDir: string;
  id: string;
  transactionId?: string;
}): IntegrationComponentLock {
  assertSafeId(options.id);
  const transactionId = z.uuid().parse(options.transactionId ?? randomUUID());
  mkdirSync(customDir(options.rootDir), { recursive: true });
  const root = new AnchoredDirectory(customDir(options.rootDir));
  let locks: AnchoredDirectory | undefined, directory: AnchoredDirectory | undefined;
  try {
    locks = root.directory(".installation-locks", true, true);
    try {
      mkdirSync(locks.name(options.id), { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw Error("Integration component is busy; reconcile its original transaction");
      throw error;
    }
    fsyncSync(locks.fd);
    directory = locks.directory(options.id, false, true);
    directory.write("owner.json", JSON.stringify({ version: 1, transactionId }), true);
    const lock = Object.freeze({}) as IntegrationComponentLock;
    componentLocks.set(lock, {
      rootDir: options.rootDir,
      id: options.id,
      transactionId,
      identity: { dev: String(directory.stat.dev), ino: String(directory.stat.ino) },
    });
    return lock;
  } finally {
    directory?.close();
    locks?.close();
    root.close();
  }
}
export function releaseIntegrationComponentLock(lock: IntegrationComponentLock): void {
  const state = componentLocks.get(lock);
  if (!state) throw Error("Unverified integration component lock");
  const opened = componentLockDirectory(state);
  try {
    opened.directory.removeFile("owner.json");
    opened.directory.close();
    opened.locks.removeDirectory(state.id, state.identity);
    componentLocks.delete(lock);
  } finally {
    opened.directory.close();
    opened.locks.close();
    opened.root.close();
  }
}
function restoreComponentLock(state: ComponentLockState): IntegrationComponentLock {
  const opened = componentLockDirectory(state);
  opened.directory.close();
  opened.locks.close();
  opened.root.close();
  const lock = Object.freeze({}) as IntegrationComponentLock;
  componentLocks.set(lock, state);
  return lock;
}
/** Server-local receipt; HTTP callers cannot choose lock identities or paths. */
export function describeIntegrationComponentLock(
  lock: IntegrationComponentLock,
): ComponentLockState {
  const state = componentLocks.get(lock);
  if (!state) throw Error("Unverified integration component lock");
  const opened = componentLockDirectory(state);
  opened.directory.close();
  opened.locks.close();
  opened.root.close();
  return structuredClone(state);
}
export function restoreIntegrationComponentLock(
  state: ComponentLockState,
): IntegrationComponentLock {
  return restoreComponentLock(state);
}
export function inspectOptionalLockedIntegrationComponent(
  lock: IntegrationComponentLock,
  signal: AbortSignal,
) {
  const state = describeIntegrationComponentLock(lock);
  try {
    lstatSync(resolveInstallTarget(state.rootDir, state.id));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return inspectLockedIntegrationComponent(lock, signal);
}
export function inspectLockedIntegrationComponent(
  lock: IntegrationComponentLock,
  signal: AbortSignal,
): { contentDigest: string; version: string; identity: { dev: string; ino: string } } {
  const state = describeIntegrationComponentLock(lock);
  const fingerprint = currentIntegrationFingerprint(state.rootDir, state.id, signal);
  if (!fingerprint) throw Error("Integration directory is missing");
  const manifest = validateIntegrationContents(
    resolveInstallTarget(state.rootDir, state.id),
    state.rootDir,
  );
  if (manifest.id !== state.id) throw Error("Integration directory and manifest identity differ");
  describeIntegrationComponentLock(lock);
  return { ...fingerprint, version: String(manifest.version) };
}
export function inspectDeclarativeIntegrationDirectory(
  directory: string,
  rootDir: string,
  signal: AbortSignal,
) {
  const stat = lstatSync(directory, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error("Unsafe integration directory");
  const manifest = validateIntegrationContents(directory, rootDir),
    value = fingerprintPreparedDirectory(directory, signal, false),
    after = lstatSync(directory, { bigint: true });
  if (stat.dev !== after.dev || stat.ino !== after.ino)
    throw Error("Integration directory changed");
  return {
    ...value,
    id: String(manifest.id),
    version: String(manifest.version),
    identity: { dev: String(stat.dev), ino: String(stat.ino) },
  };
}
/** Finish only the original terminal lock; a later writer is never released. */
export function finishIntegrationComponentLock(state: ComponentLockState): void {
  const root = new AnchoredDirectory(customDir(state.rootDir));
  let locks: AnchoredDirectory | undefined, directory: AnchoredDirectory | undefined;
  try {
    locks = root.directory(".installation-locks", false, true);
    try {
      directory = locks.directory(state.id, false, true);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (
      String(directory.stat.dev) !== state.identity.dev ||
      String(directory.stat.ino) !== state.identity.ino
    )
      return;
    if (directory.listBounded(2).length === 0) {
      directory.close();
      locks.removeDirectory(state.id, state.identity);
      return;
    }
  } finally {
    directory?.close();
    locks?.close();
    root.close();
  }
  releaseIntegrationComponentLock(restoreComponentLock(state));
}
function currentIntegrationFingerprint(
  rootDir: string,
  id: string,
  signal: AbortSignal,
): { contentDigest: string; identity: { dev: string; ino: string } } | null {
  const target = resolveInstallTarget(rootDir, id);
  let stat: import("node:fs").BigIntStats;
  try {
    stat = lstatSync(target, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw Error("Integration destination is not a regular owned directory");
  const fingerprint = fingerprintPreparedDirectory(target, signal, false);
  const after = lstatSync(target, { bigint: true });
  if (after.dev !== stat.dev || after.ino !== stat.ino)
    throw Error("Integration destination changed during inspection");
  return {
    contentDigest: fingerprint.contentDigest,
    identity: { dev: String(stat.dev), ino: String(stat.ino) },
  };
}
export function inspectInstalledIntegrationFingerprint(options: {
  rootDir: string;
  id: string;
  signal: AbortSignal;
}): { contentDigest: string; identity: { dev: string; ino: string } } | null {
  const lock = acquireIntegrationComponentLock(options);
  try {
    return currentIntegrationFingerprint(options.rootDir, options.id, options.signal);
  } finally {
    releaseIntegrationComponentLock(lock);
  }
}
const publicationSchema = z.strictObject({
  version: z.literal(1),
  transactionId: z.uuid(),
  integrationId: componentIdSchema,
  preparation: preparationReceiptSchema,
  previousContentDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
  previousIdentity: inodeSchema.nullable(),
  lockIdentity: inodeSchema,
  outcome: z.enum([
    "prepared",
    "previous-moved",
    "published",
    "commit-requested",
    "committed",
    "restore-requested",
    "restored",
  ]),
});
export type IntegrationPublicationReceipt = z.infer<typeof publicationSchema>;
export const integrationPublicationReceiptSchema = publicationSchema;
export const integrationPreparationReceiptSchema = preparationReceiptSchema;
declare const publicationJournalBrand: unique symbol;
export type IntegrationPublicationJournal = Readonly<{ [publicationJournalBrand]: true }>;
const publicationJournals = new WeakMap<
  IntegrationPublicationJournal,
  {
    directory: AnchoredDirectory;
    coordination: AnchoredDirectory;
    transactionId: string;
    closed: boolean;
  }
>();
/** Server-local purpose store descriptor. No filesystem path is accepted over HTTP. */
export function createIntegrationPublicationJournal(input: {
  directory: AnchoredDirectory;
  coordination: AnchoredDirectory;
  transactionId: string;
}): IntegrationPublicationJournal {
  z.uuid().parse(input.transactionId);
  input.directory.check();
  const handle = Object.freeze({}) as IntegrationPublicationJournal;
  publicationJournals.set(handle, {
    directory: input.directory,
    coordination: input.coordination,
    transactionId: input.transactionId,
    closed: false,
  });
  return handle;
}
export function closeIntegrationPublicationJournal(handle: IntegrationPublicationJournal): void {
  const journal = publicationJournals.get(handle);
  if (!journal) throw Error("Unverified integration publication journal");
  journal.closed = true;
}
function publicationJournal(handle: IntegrationPublicationJournal) {
  const journal = publicationJournals.get(handle);
  if (!journal || journal.closed) throw Error("Integration publication journal is unavailable");
  journal.directory.check();
  return journal;
}
function readPublicationRecord(state: PreparationState): IntegrationPublicationReceipt {
  if (state.journal) {
    const journal = publicationJournal(state.journal);
    const receipt = publicationSchema.parse(
      JSON.parse(
        journal.directory.read(`publication-${journal.transactionId}.json`, 16384).toString("utf8"),
      ),
    );
    if (receipt.transactionId !== journal.transactionId)
      throw Error("Integration publication journal identity changed");
    return receipt;
  }
  const directory = checkedWorkspace(state);
  try {
    return publicationSchema.parse(
      JSON.parse(directory.read("publication.json", 16384).toString("utf8")),
    );
  } finally {
    directory.close();
  }
}
declare const publicationBrand: unique symbol;
export type IntegrationPublication = { readonly [publicationBrand]: true };
const publications = new WeakMap<
  IntegrationPublication,
  {
    context: IntegrationArtifactPreparationContext;
    lock: IntegrationComponentLock | null;
    receipt: IntegrationPublicationReceipt;
  }
>();
function publicationState(handle: IntegrationPublication) {
  const state = publications.get(handle);
  if (!state) throw Error("Unverified integration publication");
  return state;
}
/** Releases the component lock a live publication holds; settling one without it is refused. */
function releasePublicationLock(state: { lock: IntegrationComponentLock | null }): void {
  if (!state.lock) throw Error("Unverified integration component lock");
  releaseIntegrationComponentLock(state.lock);
  state.lock = null;
}
export function assertIntegrationPublicationJournal(
  publication: IntegrationPublication,
  journal: IntegrationPublicationJournal,
): void {
  if (preparationState(publicationState(publication).context).journal !== journal)
    throw Error("Integration publication is not owned by its authenticated purpose journal");
  publicationJournal(journal);
}
function writePublication(
  context: IntegrationArtifactPreparationContext,
  receipt: IntegrationPublicationReceipt,
  exclusive = false,
) {
  const state = preparationState(context),
    directory = checkedWorkspace(state);
  try {
    const body = JSON.stringify(publicationSchema.parse(receipt));
    if (state.journal) {
      const journal = publicationJournal(state.journal);
      if (journal.transactionId !== receipt.transactionId)
        throw Error("Integration publication journal transaction mismatch");
      let guard: AnchoredDirectory | undefined;
      try {
        mkdirSync(journal.coordination.name("writer"), { mode: 0o700 });
        guard = journal.coordination.directory("writer", false, true);
        const name = `publication-${receipt.transactionId}.json`;
        if (exclusive && journal.directory.listBounded(2049).length >= 2048)
          throw Error("Integration purpose journal capacity reached");
        journal.directory.write(name, body, exclusive);
      } finally {
        if (guard) {
          const identity = { dev: String(guard.stat.dev), ino: String(guard.stat.ino) };
          guard.close();
          journal.coordination.removeDirectory("writer", identity);
        }
      }
    }
    directory.write("publication.json", body);
  } finally {
    directory.close();
  }
}
function sameDirectory(a: { dev: string; ino: string }, b: { dev: string; ino: string }) {
  return a.dev === b.dev && a.ino === b.ino;
}
function requirePublishedTarget(state: ReturnType<typeof publicationState>, signal: AbortSignal) {
  const value = currentIntegrationFingerprint(
    preparationState(state.context).rootDir,
    state.receipt.integrationId,
    signal,
  );
  if (
    !value ||
    value.contentDigest !== state.receipt.preparation.contentDigest ||
    !sameDirectory(value.identity, state.receipt.preparation.content)
  )
    throw Error("Published integration changed; preserve original transaction");
}
function loadPublication(state: ReturnType<typeof publicationState>) {
  const saved = readPublicationRecord(preparationState(state.context));
  const { outcome: _old, ...old } = state.receipt,
    { outcome: _new, ...current } = saved;
  if (JSON.stringify(old) !== JSON.stringify(current))
    throw Error("Integration publication journal changed");
  state.receipt = saved;
  return saved;
}

export async function publishPreparedIntegration(
  prepared: PreparedIntegrationArtifact,
  input: {
    transactionId: string;
    expectedPreviousContentDigest: string | null;
    expectedPreviousIdentity?: { dev: string; ino: string } | null;
    beforePublish?: (receipt: IntegrationPublicationReceipt) => void;
    journal?: IntegrationPublicationJournal;
    signal: AbortSignal;
  },
): Promise<IntegrationPublication> {
  z.uuid().parse(input.transactionId);
  const context = preparedHandles.get(prepared);
  if (!context) throw Error("Unverified prepared integration");
  const state = preparationState(context);
  if (state.phase !== "prepared" || !state.receipt)
    throw Error("Integration preparation unavailable");
  await restorePreparedIntegration({
    rootDir: state.rootDir,
    receipt: state.receipt,
    signal: input.signal,
  });
  const lock = acquireIntegrationComponentLock({
    rootDir: state.rootDir,
    id: prepared.id,
    transactionId: input.transactionId,
  });
  state.journal = input.journal;
  let effectStarted = false;
  let receipt: IntegrationPublicationReceipt | undefined;
  try {
    const previous = currentIntegrationFingerprint(state.rootDir, prepared.id, input.signal);
    if ((previous?.contentDigest ?? null) !== input.expectedPreviousContentDigest)
      throw Error("Integration destination changed since inspection");
    if (
      input.expectedPreviousIdentity !== undefined &&
      (previous
        ? !input.expectedPreviousIdentity ||
          !sameDirectory(previous.identity, input.expectedPreviousIdentity)
        : input.expectedPreviousIdentity !== null)
    )
      throw Error("Integration destination identity changed since inspection");
    const lockState = componentLocks.get(lock);
    if (!lockState) throw Error("Unverified integration component lock");
    receipt = {
      version: 1,
      transactionId: input.transactionId,
      integrationId: prepared.id,
      preparation: state.receipt,
      previousContentDigest: previous?.contentDigest ?? null,
      previousIdentity: previous?.identity ?? null,
      lockIdentity: lockState.identity,
      outcome: "prepared",
    };
    writePublication(context, receipt, true);
    input.beforePublish?.(structuredClone(receipt));
    input.signal.throwIfAborted();
    const workspace = checkedWorkspace(state);
    try {
      const target = resolveInstallTarget(state.rootDir, prepared.id);
      state.phase = "published";
      effectStarted = true;
      if (previous) {
        renameSync(target, workspace.name("previous"));
        fsyncSync(workspace.fd);
        const root = new AnchoredDirectory(customDir(state.rootDir));
        try {
          fsyncSync(root.fd);
        } finally {
          root.close();
        }
        receipt.outcome = "previous-moved";
        writePublication(context, receipt);
      }
      renameSync(workspace.name("content"), target);
      fsyncSync(workspace.fd);
      const root = new AnchoredDirectory(customDir(state.rootDir));
      try {
        fsyncSync(root.fd);
      } finally {
        root.close();
      }
      receipt.outcome = "published";
      writePublication(context, receipt);
      const handle = Object.freeze({}) as IntegrationPublication;
      publications.set(handle, { context, lock, receipt });
      requirePublishedTarget(publicationState(handle), new AbortController().signal);
      return handle;
    } finally {
      workspace.close();
    }
  } catch (error) {
    if (!effectStarted) {
      if (receipt) {
        const previous = currentIntegrationFingerprint(
          state.rootDir,
          prepared.id,
          new AbortController().signal,
        );
        if (
          (previous?.contentDigest ?? null) !== receipt.previousContentDigest ||
          (previous &&
            (!receipt.previousIdentity ||
              !sameDirectory(previous.identity, receipt.previousIdentity)))
        )
          throw Error("Integration pre-publication failure requires reconciliation", {
            cause: error,
          });
        receipt.outcome = "restored";
        writePublication(context, receipt);
        state.phase = "published";
      }
      releaseIntegrationComponentLock(lock);
    }
    throw error;
  }
}
export function describeIntegrationPublication(
  handle: IntegrationPublication,
): IntegrationPublicationReceipt {
  return structuredClone(loadPublication(publicationState(handle)));
}
/** Read only the fixed journal belonging to an already retained preparation. */
export function inspectIntegrationPublication(options: {
  rootDir: string;
  preparation: IntegrationPreparationReceipt;
  transactionId: string;
  journal?: IntegrationPublicationJournal;
}): IntegrationPublicationReceipt {
  const preparation = preparationReceiptSchema.parse(options.preparation);
  const state: PreparationState = {
    rootDir: resolve(options.rootDir),
    preparationId: preparation.preparationId,
    workspace: preparation.workspace,
    phase: "published",
    receipt: preparation,
    journal: options.journal,
  };
  const directory = checkedWorkspace(state);
  try {
    const receipt = readPublicationRecord(state);
    if (
      receipt.transactionId !== options.transactionId ||
      JSON.stringify(receipt.preparation) !== JSON.stringify(preparation)
    )
      throw Error("Integration publication does not belong to its original preparation");
    return receipt;
  } finally {
    directory.close();
  }
}
export async function restoreIntegrationPublication(options: {
  rootDir: string;
  receipt: IntegrationPublicationReceipt;
  signal: AbortSignal;
  journal?: IntegrationPublicationJournal;
}): Promise<IntegrationPublication> {
  const receipt = publicationSchema.parse(options.receipt);
  const context = Object.freeze({}) as IntegrationArtifactPreparationContext;
  preparations.set(context, {
    rootDir: resolve(options.rootDir),
    preparationId: receipt.preparation.preparationId,
    workspace: receipt.preparation.workspace,
    phase: "published",
    receipt: receipt.preparation,
    journal: options.journal,
  });
  const handle = Object.freeze({}) as IntegrationPublication;
  publications.set(handle, { context, lock: null, receipt });
  const actual = loadPublication(publicationState(handle));
  const terminal = actual.outcome === "committed" || actual.outcome === "restored";
  const lockState = {
    rootDir: options.rootDir,
    id: receipt.integrationId,
    transactionId: receipt.transactionId,
    identity: receipt.lockIdentity,
  };
  if (!terminal) publicationState(handle).lock = restoreComponentLock(lockState);
  else {
    const path = join(customDir(options.rootDir), ".installation-locks", receipt.integrationId);
    let identity: import("node:fs").BigIntStats | null = null;
    try {
      identity = lstatSync(path, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (
      identity &&
      sameDirectory({ dev: String(identity.dev), ino: String(identity.ino) }, receipt.lockIdentity)
    ) {
      const root = new AnchoredDirectory(customDir(options.rootDir));
      let locks: AnchoredDirectory | undefined, directory: AnchoredDirectory | undefined;
      try {
        locks = root.directory(".installation-locks", false, true);
        directory = locks.directory(receipt.integrationId, false, true);
        if (
          !sameDirectory(
            { dev: String(directory.stat.dev), ino: String(directory.stat.ino) },
            receipt.lockIdentity,
          )
        )
          throw Error("Original integration lock changed");
        if (directory.listBounded(2).length === 0) {
          directory.close();
          locks.removeDirectory(receipt.integrationId, receipt.lockIdentity);
        } else {
          // Directory inode numbers can be reused after the original lock is
          // removed. A completed receipt observes its result; it must never
          // adopt or release a later transaction's lock on that inode.
          const owner = z
            .strictObject({ version: z.literal(1), transactionId: z.uuid() })
            .parse(JSON.parse(directory.read("owner.json", 2048).toString("utf8")));
          if (owner.transactionId === receipt.transactionId)
            publicationState(handle).lock = restoreComponentLock(lockState);
        }
      } finally {
        directory?.close();
        locks?.close();
        root.close();
      }
    }
  }
  if (["published", "commit-requested"].includes(actual.outcome))
    requirePublishedTarget(publicationState(handle), options.signal);
  return handle;
}
export async function settleIntegrationPublication(
  handle: IntegrationPublication,
  decision: "commit" | "restore",
  signal: AbortSignal,
): Promise<{ outcome: "committed" | "restored"; contentDigest: string | null }> {
  const state = publicationState(handle),
    receipt = loadPublication(state),
    preparation = preparationState(state.context);
  const terminal = receipt.outcome === "committed" || receipt.outcome === "restored";
  if (terminal && (decision === "commit") !== (receipt.outcome === "committed"))
    throw Error("Integration transaction already settled with a different decision");
  if (!terminal && !state.lock)
    throw Error("Integration transaction has no original component lock");
  const workspace = checkedWorkspace(preparation);
  let guard: AnchoredDirectory | undefined;
  try {
    try {
      mkdirSync(workspace.name("settlement-writer"), { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw Error("Integration settlement is busy");
      throw error;
    }
    guard = workspace.directory("settlement-writer");
    const target = resolveInstallTarget(preparation.rootDir, receipt.integrationId);
    const removeOwned = (
      name: string,
      expected: { dev: string; ino: string },
      expectedDigest: string | null,
      verifyDigest: boolean,
    ) => {
      let current: import("node:fs").BigIntStats;
      try {
        current = lstatSync(workspace.name(name), { bigint: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      if (
        !current.isDirectory() ||
        String(current.dev) !== expected.dev ||
        String(current.ino) !== expected.ino
      )
        throw Error("Integration transaction directory changed");
      if (
        verifyDigest &&
        fingerprintPreparedDirectory(workspace.name(name), signal, false).contentDigest !==
          expectedDigest
      )
        throw Error("Integration transaction bytes changed");
      rmSync(workspace.name(name), { recursive: true, force: false });
      fsyncSync(workspace.fd);
    };
    if (terminal) {
      if (receipt.outcome === "restored") {
        removeOwned(
          "rejected",
          receipt.preparation.content,
          receipt.preparation.contentDigest,
          false,
        );
        removeOwned(
          "content",
          receipt.preparation.content,
          receipt.preparation.contentDigest,
          false,
        );
      }
      if (state.lock) releasePublicationLock(state);
      return {
        outcome: receipt.outcome as "committed" | "restored",
        contentDigest:
          receipt.outcome === "committed"
            ? receipt.preparation.contentDigest
            : receipt.previousContentDigest,
      };
    }
    if (decision === "commit") {
      if (receipt.outcome === "restore-requested")
        throw Error("Integration transaction was restored");
      requirePublishedTarget(state, signal);
      const wasRequested = receipt.outcome === "commit-requested";
      receipt.outcome = "commit-requested";
      writePublication(state.context, receipt);
      if (receipt.previousIdentity)
        removeOwned(
          "previous",
          receipt.previousIdentity,
          receipt.previousContentDigest,
          !wasRequested,
        );
      receipt.outcome = "committed";
      writePublication(state.context, receipt);
      releasePublicationLock(state);
      return { outcome: "committed", contentDigest: receipt.preparation.contentDigest };
    }
    if (receipt.outcome === "commit-requested")
      throw Error("Integration transaction was committed");
    {
      if (receipt.outcome !== "restore-requested") {
        if (receipt.outcome === "prepared" || receipt.outcome === "previous-moved") {
          const current = currentIntegrationFingerprint(
            preparation.rootDir,
            receipt.integrationId,
            signal,
          );
          const newTarget =
            current &&
            sameDirectory(current.identity, receipt.preparation.content) &&
            current.contentDigest === receipt.preparation.contentDigest;
          if (!newTarget) {
            if (
              current &&
              (!receipt.previousIdentity ||
                !sameDirectory(current.identity, receipt.previousIdentity) ||
                current.contentDigest !== receipt.previousContentDigest)
            )
              throw Error("Integration destination changed before restoration");
            const original = workspace.directory("content", false, true);
            try {
              if (
                !sameDirectory(
                  { dev: String(original.stat.dev), ino: String(original.stat.ino) },
                  receipt.preparation.content,
                ) ||
                fingerprintPreparedDirectory(workspace.name("content"), signal).contentDigest !==
                  receipt.preparation.contentDigest
              )
                throw Error("Prepared integration changed before restoration");
            } finally {
              original.close();
            }
          }
        } else requirePublishedTarget(state, signal);
        receipt.outcome = "restore-requested";
        writePublication(state.context, receipt);
      }
      const current = currentIntegrationFingerprint(
        preparation.rootDir,
        receipt.integrationId,
        signal,
      );
      if (
        current &&
        sameDirectory(current.identity, receipt.preparation.content) &&
        current.contentDigest === receipt.preparation.contentDigest
      ) {
        renameSync(target, workspace.name("rejected"));
        fsyncSync(workspace.fd);
      } else if (
        current &&
        (!receipt.previousIdentity ||
          !sameDirectory(current.identity, receipt.previousIdentity) ||
          current.contentDigest !== receipt.previousContentDigest)
      )
        throw Error("Integration destination changed during restore");
      const after = currentIntegrationFingerprint(
        preparation.rootDir,
        receipt.integrationId,
        signal,
      );
      if (!after && receipt.previousIdentity) {
        const previous = workspace.directory("previous", false, false);
        try {
          if (
            String(previous.stat.dev) !== receipt.previousIdentity.dev ||
            String(previous.stat.ino) !== receipt.previousIdentity.ino ||
            fingerprintPreparedDirectory(workspace.name("previous"), signal, false)
              .contentDigest !== receipt.previousContentDigest
          )
            throw Error("Original integration backup changed");
        } finally {
          previous.close();
        }
        renameSync(workspace.name("previous"), target);
        fsyncSync(workspace.fd);
      }
      const restored = currentIntegrationFingerprint(
        preparation.rootDir,
        receipt.integrationId,
        signal,
      );
      if (
        (restored?.contentDigest ?? null) !== receipt.previousContentDigest ||
        (restored &&
          receipt.previousIdentity &&
          !sameDirectory(restored.identity, receipt.previousIdentity))
      )
        throw Error("Integration restoration is not proven");
      const root = new AnchoredDirectory(customDir(preparation.rootDir));
      try {
        fsyncSync(root.fd);
      } finally {
        root.close();
      }
      receipt.outcome = "restored";
      writePublication(state.context, receipt);
    }
    removeOwned("rejected", receipt.preparation.content, receipt.preparation.contentDigest, false);
    removeOwned("content", receipt.preparation.content, receipt.preparation.contentDigest, false);
    releasePublicationLock(state);
    return { outcome: "restored", contentDigest: receipt.previousContentDigest };
  } finally {
    if (guard) {
      const identity = { dev: String(guard.stat.dev), ino: String(guard.stat.ino) };
      guard.close();
      workspace.removeDirectory("settlement-writer", identity);
    }
    workspace.close();
  }
}

export interface RemoveOptions {
  rootDir: string;
  id: string;
}

export interface IntegrationRollbackBackup {
  id: string;
  backupDirectory: string;
}

function validateIntegrationRollbackBackup(
  rootDir: string,
  backup: IntegrationRollbackBackup,
): { target: string; backupDirectory: string } {
  const target = resolveInstallTarget(rootDir, backup.id);
  const parent = resolve(customDir(rootDir));
  const backupDirectory = resolve(backup.backupDirectory);
  const expectedPrefix = `.rollback-integration-${backup.id}-`;
  if (
    dirname(backupDirectory) !== parent ||
    !basename(backupDirectory).startsWith(expectedPrefix) ||
    !/^[a-f0-9]{12}$/.test(basename(backupDirectory).slice(expectedPrefix.length))
  ) {
    throw new Error("Invalid integration rollback backup path");
  }
  return { target, backupDirectory };
}

export function backupInstalledIntegration(
  rootDir: string,
  id: string,
): IntegrationRollbackBackup | null {
  const lock = acquireIntegrationComponentLock({ rootDir, id });
  try {
    return backupInstalledIntegrationUnlocked(rootDir, id);
  } finally {
    releaseIntegrationComponentLock(lock);
  }
}
export function restoreInstalledIntegration(
  rootDir: string,
  backup: IntegrationRollbackBackup,
): void {
  const lock = acquireIntegrationComponentLock({ rootDir, id: backup.id });
  try {
    restoreInstalledIntegrationUnlocked(rootDir, backup);
  } finally {
    releaseIntegrationComponentLock(lock);
  }
}
/** Copy an installed artifact aside while leaving the active files available. */
function backupInstalledIntegrationUnlocked(
  rootDir: string,
  id: string,
): IntegrationRollbackBackup | null {
  const target = resolveInstallTarget(rootDir, id);
  if (!existsSync(target)) return null;
  const backup: IntegrationRollbackBackup = {
    id,
    backupDirectory: join(
      customDir(rootDir),
      `.rollback-integration-${id}-${randomBytes(6).toString("hex")}`,
    ),
  };
  const validated = validateIntegrationRollbackBackup(rootDir, backup);
  cpSync(target, validated.backupDirectory, { recursive: true, errorOnExist: true, force: false });
  return backup;
}

/** Restore the exact artifact snapshot after a failed multi-component update. */
function restoreInstalledIntegrationUnlocked(
  rootDir: string,
  backup: IntegrationRollbackBackup,
): void {
  const { target, backupDirectory } = validateIntegrationRollbackBackup(rootDir, backup);
  if (!existsSync(backupDirectory)) throw new Error("Integration rollback backup is missing");
  const restoreStage = createStagePath(rootDir, `restore-${backup.id}`);
  try {
    cpSync(backupDirectory, restoreStage, { recursive: true, errorOnExist: true, force: false });
    if (existsSync(target))
      throw Error(
        "Historical integration rollback lacks a publication ownership receipt; preserve the current integration and reconcile the original journal",
      );
    applyInstalledModes(restoreStage);
    renameSync(restoreStage, target);
  } catch (error) {
    rmSync(restoreStage, { recursive: true, force: true });
    throw error;
  }
  discardInstalledIntegrationBackup(rootDir, backup);
}

export function discardInstalledIntegrationBackup(
  rootDir: string,
  backup: IntegrationRollbackBackup,
): void {
  const { backupDirectory } = validateIntegrationRollbackBackup(rootDir, backup);
  rmSync(backupDirectory, { recursive: true, force: true });
}

function removeIntegrationUnlocked(opts: RemoveOptions): { directory: string } {
  const target = resolveInstallTarget(opts.rootDir, opts.id);
  if (!existsSync(target)) {
    throw new Error(
      `Community integration '${opts.id}' is not installed (${target} does not exist)`,
    );
  }
  rmSync(target, { recursive: true, force: true });
  return { directory: target };
}

export interface PackageOptions {
  rootDir: string;
  /** Installed community integration id. */
  id?: string;
  /** Explicit source directory, useful before an integration is installed. */
  source?: string;
  outFile: string;
  onLog?: InstallOptions["onLog"];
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

// The artifact contract. Packaging copies exactly these entries into a fresh
// staging directory; everything else in the source tree — dotfiles, `.env*`,
// VCS data, sources, tests, source maps, lockfiles, `node_modules`, caches,
// files below `assets/` outside the archive layout — is simply never
// collected, so it cannot leak into a release even if it sits next to a
// declared file.
const MAX_LOCALE_FILES = 100;
const MAX_LOCALE_BYTES = 256 * 1024;
const MAX_PREVIEW_BYTES = 64 * 1024;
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

function oversizedArtifactFile(relativePath: string, maxBytes: number): Error {
  return new Error(`Artifact file ${relativePath} exceeds its ${maxBytes}-byte limit`);
}

function tooManyAssetFiles(): Error {
  return new Error(`Artifact holds more than ${INTEGRATION_ARCHIVE_LIMITS.assetFiles} asset files`);
}

/**
 * An asset path the file route would never serve. Refused rather than left
 * behind or installed unserved, so an asset URL never answers 404.
 */
function assertAssetPathLength(path: string): void {
  if (path.length > INTEGRATION_ARCHIVE_LIMITS.pathLength) {
    throw new Error(
      `Asset path ${path} is longer than ${INTEGRATION_ARCHIVE_LIMITS.pathLength} characters, the longest path the web app serves`,
    );
  }
}

/**
 * Build the exact list of files the artifact may contain. Generated metadata and
 * license output are produced as in-memory contents so packaging never mutates
 * the caller's source directory.
 */
function collectArtifactFiles(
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
    const staged = collectStagedFile(directory, relativePreview, MAX_PREVIEW_BYTES, true);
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

function regularDirectory(absolute: string): boolean {
  try {
    const stats = lstatSync(absolute);
    return stats.isDirectory() && !stats.isSymbolicLink();
  } catch {
    return false;
  }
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

const ARTIFACT_METADATA_FILE = "openmapx-artifact.json";
// Fixed build stamp so the same source always produces byte-identical output.
const DETERMINISTIC_TIMESTAMP = "1970-01-01T00:00:00Z";

function manifestDeclaresBackendEntry(manifest: Record<string, unknown>): boolean {
  const backend = manifest.backend;
  return (
    typeof backend === "object" &&
    backend !== null &&
    typeof (backend as Record<string, unknown>).entry === "string"
  );
}

function manifestDeclaresMigrations(manifest: Record<string, unknown>): boolean {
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

function manifestDeclaresWebEntry(manifest: Record<string, unknown>): boolean {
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

function assertCompatibleManifestProtocol(manifest: Record<string, unknown>): void {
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

/**
 * The same metadata `writeArtifactMetadata` persists, returned instead of
 * written. Packaging stages it so the caller's source tree is left untouched.
 */
function buildArtifactMetadata(manifest: Record<string, unknown>, builtAt: string): string | null {
  if (typeof manifest.id !== "string") return null;
  const metadata: ArtifactMetadata = {
    schemaVersion: 1,
    id: manifest.id,
    platformVersion: PLATFORM_VERSION,
    builtAt,
  };
  return JSON.stringify(metadata, null, 2);
}

function validateArtifactMetadata(directory: string, manifest: Record<string, unknown>): void {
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
  resolveLayerSelectorPreview(directory, manifest);
  assertFrontendLayout(directory, manifest, "source");
  assertBackendLayout(directory, manifest, "source");

  // Authoring dependencies and sources may exist in the source tree. The
  // explicit file allowlist below never stages them; received artifacts are
  // still rejected by assertNoShippedNodeModules and assertInstallableBackend
  // before installation.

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

export function removeIntegration(opts: RemoveOptions): { directory: string } {
  const lock = acquireIntegrationComponentLock({ rootDir: opts.rootDir, id: opts.id });
  try {
    return removeIntegrationUnlocked(opts);
  } finally {
    releaseIntegrationComponentLock(lock);
  }
}
