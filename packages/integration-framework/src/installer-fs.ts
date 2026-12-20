import { createHash, randomBytes } from "node:crypto";
import {
  type BigIntStats,
  constants as C,
  chmodSync,
  closeSync,
  createReadStream,
  type Dirent,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { AnchoredDirectory } from "@openmapx/core/build-artifacts";
import { assertTrustedConfigurationSchema } from "@openmapx/core/services/configuration-schema";
import { isComponentId } from "@openmapx/extension-contracts/identifiers";
import {
  assertAgentLoads,
  assertArtifactLayout,
  assertCompatibleManifestProtocol,
  assertManifestFile,
  readManifest,
  resolveLayerSelectorPreview,
  validateArtifactMetadata,
} from "./artifact-layout";
import { extractIntegrationArtifactStream } from "./artifact-stream";
import { validateManifest } from "./manifest";

/** Every integration this module installs, validates or packages is a community one. */
export const COMMUNITY = { firstParty: false } as const;

export interface IntegrationSummary {
  id: string;
  name: string;
  version: string;
  quality: string;
  directory: string;
}

export function customDir(rootDir: string): string {
  return join(rootDir, "custom_integrations");
}

// Installed files get these modes whatever the source, the archive or the
// umask declared. The operations agent trusts installed integrations by the
// digests it records, not by modes; fixed modes keep installs reproducible.
export const INSTALLED_DIRECTORY_MODE = 0o755;
export const INSTALLED_FILE_MODE = 0o644;

/** Create `custom_integrations/` when it is missing; it must be a real directory. */
export function prepareCustomDir(rootDir: string): void {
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
export function applyInstalledModes(directory: string): void {
  chmodSync(directory, INSTALLED_DIRECTORY_MODE);
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) applyInstalledModes(path);
    else if (entry.isFile()) chmodSync(path, INSTALLED_FILE_MODE);
  }
}

export const STAGING_DIR_NAME = ".staging";
export const DEFAULT_MAX_ARTIFACT_BYTES = 200 * 1024 * 1024;

export function stagingDir(rootDir: string): string {
  return join(customDir(rootDir), STAGING_DIR_NAME);
}

export function createStagePath(rootDir: string, prefix: string): string {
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
export function assertSafeId(id: string): void {
  if (!isComponentId(id)) {
    throw new Error(
      `Invalid integration id "${id}" — use at most 48 lowercase letters, digits and single hyphens, starting and ending with a letter or digit`,
    );
  }
}

/** Resolve the install target and verify it stays under `customDir`. */
export function resolveInstallTarget(rootDir: string, id: string): string {
  assertSafeId(id);
  const base = resolve(customDir(rootDir));
  const target = resolve(join(base, id));
  if (!target.startsWith(`${base}/`) && target !== base) {
    // Unreachable given the slug regex, but keep as a defensive guard.
    throw new Error(`Resolved install target ${target} escapes ${base}`);
  }
  return target;
}

export function builtInIntegrationIds(rootDir: string): Set<string> {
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

export function sameDirectory(a: { dev: string; ino: string }, b: { dev: string; ino: string }) {
  return a.dev === b.dev && a.ino === b.ino;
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
  assertArtifactLayout(stage, manifest, "installed");
  if (options.artifact) validateArtifactMetadata(stage, manifest);
  if (!options.allowLinks) assertOnlyFilesAndDirectories(stage);
  applyInstalledModes(stage);
  assertAgentLoads(stage, id);
  return { id, manifest };
}

export function validatePreparedIntegration(
  directory: string,
  rootDir: string,
): Record<string, unknown> {
  const manifest = validateIntegrationContents(directory, rootDir);
  assertCompatibleManifestProtocol(manifest);
  return manifest;
}

// Inventory and removal must still work when a rollback disables an installed integration.
export function validateIntegrationContents(
  directory: string,
  rootDir: string,
): Record<string, unknown> {
  assertManifestFile(directory);
  const manifest = readManifest(directory);
  if (!manifest || typeof manifest.id !== "string")
    throw Error("Source has no manifest.json with a string id");
  const validation = validateManifest(manifest, COMMUNITY);
  if (!validation.valid) throw Error(`Manifest validation failed: ${validation.errors.join("; ")}`);
  assertSafeId(manifest.id);
  assertDoesNotShadowBuiltIn(rootDir, manifest.id);
  assertArtifactLayout(directory, manifest, "installed");
  validateArtifactMetadata(directory, manifest);
  assertAgentLoads(directory, manifest.id);
  return manifest;
}

export function fingerprintPreparedDirectory(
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

export function privatizeIntegrationDirectory(root: string, signal: AbortSignal): void {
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

export function currentIntegrationFingerprint(
  rootDir: string,
  id: string,
  signal: AbortSignal,
): { contentDigest: string; identity: { dev: string; ino: string } } | null {
  const target = resolveInstallTarget(rootDir, id);
  let stat: BigIntStats;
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

function assertArtifactFileSize(path: string, maxBytes: number): void {
  const size = statSync(path).size;
  if (size > maxBytes) {
    throw new Error(`Artifact size ${size} exceeds max ${maxBytes} bytes`);
  }
}

export function normalizeExtractedArtifactRoot(extractRoot: string, promoted: string): string {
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
