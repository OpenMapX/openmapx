import { randomUUID } from "node:crypto";
import { createReadStream, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { AnchoredDirectory } from "@openmapx/core/build-artifacts";
import { gitShallowCloneSnapshot, safeDownload } from "@openmapx/core/server";
import { componentIdSchema } from "@openmapx/extension-contracts/identifiers";
import z from "zod/v4";
import { extractIntegrationArtifactStream } from "./artifact-stream";
import {
  customDir,
  DEFAULT_MAX_ARTIFACT_BYTES,
  fingerprintPreparedDirectory,
  normalizeExtractedArtifactRoot,
  prepareCustomDir,
  privatizeIntegrationDirectory,
  STAGING_DIR_NAME,
  stagingDir,
  validatePreparedIntegration,
} from "./installer-fs";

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

export const inodeSchema = z.strictObject({
  dev: z.string().regex(/^[0-9]{1,32}$/),
  ino: z.string().regex(/^[0-9]{1,32}$/),
});

export const integrationPreparationReceiptSchema = z.strictObject({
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

export type IntegrationPreparationReceipt = z.infer<typeof integrationPreparationReceiptSchema>;

export interface PreparationState {
  rootDir: string;
  preparationId: string;
  workspace: { dev: string; ino: string };
  phase: "empty" | "preparing" | "prepared" | "published" | "discarded";
  receipt?: IntegrationPreparationReceipt;
  manifest?: Record<string, unknown>;
}

const preparations = new WeakMap<IntegrationArtifactPreparationContext, PreparationState>();
const preparedHandles = new WeakMap<
  PreparedIntegrationArtifact,
  IntegrationArtifactPreparationContext
>();

export function preparationState(context: IntegrationArtifactPreparationContext): PreparationState {
  const state = preparations.get(context);
  if (!state) throw Error("Unverified integration preparation context");
  return state;
}

export function registerPreparationState(
  state: PreparationState,
): IntegrationArtifactPreparationContext {
  const context = Object.freeze({}) as IntegrationArtifactPreparationContext;
  preparations.set(context, state);
  return context;
}

export function preparedContext(
  prepared: PreparedIntegrationArtifact,
): IntegrationArtifactPreparationContext {
  const context = preparedHandles.get(prepared);
  if (!context) throw Error("Unverified prepared integration");
  return context;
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

export function checkedWorkspace(state: PreparationState): AnchoredDirectory {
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
    return registerPreparationState({
      rootDir,
      preparationId,
      workspace: { dev: String(workspace.stat.dev), ino: String(workspace.stat.ino) },
      phase: "empty",
    });
  } finally {
    workspace?.close();
    staging?.close();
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

export function finishIntegrationPreparation(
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
      const receipt = integrationPreparationReceiptSchema.parse({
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
  const context = preparedContext(prepared);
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
  const receipt = integrationPreparationReceiptSchema.parse(options.receipt);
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
    const context = registerPreparationState(state);
    return preparedHandle(context, receipt);
  } finally {
    directory.close();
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
