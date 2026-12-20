// Orchestrates installing, removing, validating, and bundling community
// integrations under `custom_integrations/`. The CLI (`pnpm openmapx
// integrations …`) and the operations agent's integration store
// (`packages/cli/src/lib/integration-store.ts`) both call into this module so
// they share one source of truth.
//
// Community install/package entry points accept a prebuilt backend bundle,
// migrations and assets, never unbundled source or native add-ons: the host
// never compiles installed code.

import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { assertAllowedGitUrl, gitShallowClone, safeDownload } from "@openmapx/core/server";
import {
  builtInIntegrationIds,
  createStagePath,
  DEFAULT_MAX_ARTIFACT_BYTES,
  extractIntegrationArchive,
  prepareCustomDir,
  privatizeIntegrationDirectory,
  resolveInstallTarget,
  stagingDir,
  validateStagedIntegration,
} from "./installer-fs";
import { inspectInstalledIntegrationFingerprint } from "./installer-locks";
import {
  checkedWorkspace,
  createIntegrationArtifactPreparation,
  discardIntegrationPreparation,
  finishIntegrationPreparation,
  preparationState,
} from "./installer-preparation";
import {
  type IntegrationPublicationReceipt,
  normalizeCompletedCliInstallation,
  publishPreparedIntegration,
  retireCompletedCliPreparation,
  settleIntegrationPublication,
} from "./installer-publication";

export {
  assertInstallableBackend,
  assertInstallableFrontend,
  integrationBackendBundlePath,
  resolveLayerSelectorPreview,
} from "./artifact-layout";
export {
  extractIntegrationArchive,
  type IntegrationSummary,
  type ListOptions,
  listIntegrations,
  type StagedIntegrationOptions,
  type ValidateResult,
  validateIntegrationDirectory,
  validateStagedIntegration,
} from "./installer-fs";
export {
  acquireIntegrationComponentLock,
  backupInstalledIntegration,
  describeIntegrationComponentLock,
  discardInstalledIntegrationBackup,
  finishIntegrationComponentLock,
  type IntegrationComponentLock,
  type IntegrationRollbackBackup,
  inspectDeclarativeIntegrationDirectory,
  inspectInstalledIntegrationFingerprint,
  inspectLockedIntegrationComponent,
  inspectOptionalLockedIntegrationComponent,
  type RemoveOptions,
  releaseIntegrationComponentLock,
  removeIntegration,
  restoreInstalledIntegration,
  restoreIntegrationComponentLock,
} from "./installer-locks";
export {
  type PackageOptions,
  type PackageResult,
  packageIntegration,
} from "./installer-package";
export {
  createIntegrationArtifactPreparation,
  describeIntegrationPreparationRoot,
  describePreparedIntegration,
  discardIntegrationPreparation,
  type IntegrationArtifactPreparationContext,
  type IntegrationPreparationReceipt,
  integrationPreparationReceiptSchema,
  type PreparedIntegrationArtifact,
  prepareIntegrationArtifact,
  prepareIntegrationSource,
  prepareRemoteIntegrationArtifact,
  restorePreparedIntegration,
} from "./installer-preparation";
export {
  assertIntegrationPublicationJournal,
  closeIntegrationPublicationJournal,
  createIntegrationPublicationJournal,
  describeIntegrationPublication,
  type IntegrationPublication,
  type IntegrationPublicationJournal,
  type IntegrationPublicationReceipt,
  inspectIntegrationPublication,
  integrationPublicationReceiptSchema,
  publishPreparedIntegration,
  restoreIntegrationPublication,
  settleIntegrationPublication,
} from "./installer-publication";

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
    const { id } = validateStagedIntegration(stage, {
      builtInIds: builtInIntegrationIds(opts.rootDir),
      artifact: opts.sourceKind === "artifact",
      allowLinks: true,
    });

    // The schema regex already enforces the slug shape, but resolveInstallTarget
    // (via assertSafeId) gives a single point of defense if the schema ever
    // loosens AND verifies the resolved path stays under custom_integrations/.
    const target = resolveInstallTarget(opts.rootDir, id);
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
