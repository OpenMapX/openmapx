import { randomUUID } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statfsSync,
} from "node:fs";
import { join } from "node:path";
import { Writable } from "node:stream";
import * as control from "@openmapx/core/build-artifacts";
import {
  BUILD_RECORD_DIR,
  type BuildRecord,
  type BuildRecordV2,
  type BundleManifest,
  buildArtifactSpec,
  buildRecordSchema,
  DEFAULT_ARTIFACT_ARCHIVE_LIMITS,
  osrmTransferMetadata,
  runtimeImageMismatches as sharedRuntimeImageMismatches,
  type ValidatedBuildBundle,
  validateBuildBundle,
  withDataDirectory,
  writeBuildBundle,
} from "@openmapx/core/build-artifacts";
import {
  inspectMotisPortableDestination,
  materializeMotisPortableDestination,
} from "@openmapx/core/build-artifacts/motis-destination";
import {
  type ArtifactFilePublicationResult,
  artifactPublicationFingerprint,
  movePreviousGeneration,
  previousGenerationBundle,
  publishValidatedBuild,
} from "@openmapx/core/build-artifacts/publication";
import * as dm from "@openmapx/core/data-manager-sdk";
import { artifactExportOperationSchema } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { execa } from "execa";
import { runsFromAgentBundle } from "./agent-bundle";
import {
  type CliArtifactOwner,
  closeCliArtifactOwner,
  openCliArtifactOwner,
  settleCliArtifactOwner,
  settleCliReadOnlyExport,
} from "./artifact-ownership";
import { dataManagerUrl } from "./data-manager-url";
import { dockerCompose, runningComposeServicesStrict } from "./docker";
import {
  assertCliExecutionAvailable,
  cliAcquisitionOptions,
  cliProcessOptions,
} from "./execution-deadline";
import { formatBytes } from "./output";
import { repoPaths, resolveInvocationPath } from "./paths";

export {
  BUILD_ARTIFACTS,
  BUILD_RECORD_DIR,
  BUNDLE_MANIFEST_PATH,
  type BuildArtifactSpec,
  type BuildRecord,
  type BuildRecordV2,
  type BundleFile,
  type BundleManifest,
  buildArtifactSpec,
  type ImageMismatch,
} from "@openmapx/core/build-artifacts";

import { cliDataManagerToken } from "./data-manager-token";

function dataRootFor(rootDir?: string): string {
  return join(repoPaths(rootDir).infraDir, "data");
}

function buildRecordPath(dataRoot: string, serviceId: string): string {
  return join(dataRoot, BUILD_RECORD_DIR, `${serviceId}.json`);
}

export function writeBuildRecord(record: BuildRecord | BuildRecordV2, rootDir?: string): string {
  const path = buildRecordPath(dataRootFor(rootDir), record.service);
  const checked = buildRecordSchema.parse(record);
  mkdirSync(dataRootFor(rootDir), { recursive: true });
  withDataDirectory(dataRootFor(rootDir), "", (root) => {
    const directory = root.directory(BUILD_RECORD_DIR, true);
    try {
      directory.write(`${checked.service}.json`, `${JSON.stringify(checked)}\n`);
    } finally {
      directory.close();
    }
  });
  return path;
}

export function readBuildRecord(
  serviceId: string,
  rootDir?: string,
): BuildRecord | BuildRecordV2 | undefined {
  const path = buildRecordPath(dataRootFor(rootDir), serviceId);
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf-8")) as BuildRecord | BuildRecordV2;
}

/**
 * Where a build came from: the selected release, and the commit of the
 * checkout whose CLI ran it. The operations agent's bundled CLI is not the
 * checkout's code, so it records the release alone and runs no git in the
 * checkout. A transferable graph must distinguish a local checkout from an unreadable release.
 */
export async function buildProvenance(
  rootDir?: string,
  options: { bundled?: boolean; strictRelease?: boolean } = {},
): Promise<Pick<BuildRecord, "revision" | "release">> {
  const paths = repoPaths(rootDir);
  let release: string | undefined;
  try {
    release = services.readAppliedRelease(paths.infraDir)?.manifest.release;
  } catch (error) {
    if (options.strictRelease) throw error;
  }
  let revision: string | undefined;
  if (!(options.bundled ?? runsFromAgentBundle())) {
    const result = await execa("git", ["rev-parse", "HEAD"], {
      ...cliProcessOptions(),
      cwd: paths.root,
      reject: false,
    });
    revision = (result.exitCode === 0 ? String(result.stdout).trim() : "") || undefined;
  }
  return { ...(revision ? { revision } : {}), ...(release ? { release } : {}) };
}

export async function currentRevision(rootDir?: string): Promise<string | undefined> {
  return (await buildProvenance(rootDir)).revision;
}

export interface ExportBuildBundleOptions {
  runningServices?: (ids: string[]) => Promise<string[]>;
  serviceId: string;
  bundle: string;
  rootDir?: string;
}
export async function exportBuildBundle(
  opts: ExportBuildBundleOptions,
): Promise<BundleManifest & { archiveSha256: string }> {
  const dataRoot = dataRootFor(opts.rootDir);
  const record = readBuildRecord(opts.serviceId, opts.rootDir);
  if (!record)
    throw Error(
      opts.serviceId === "motis"
        ? 'No build record for "motis". Transit sync does not record its MOTIS builds yet, so only MOTIS data imported from a bundle can be exported.'
        : `No build record for "${opts.serviceId}". Run openmapx services build ${opts.serviceId} first.`,
    );
  if (
    opts.serviceId === "motis" &&
    !record.runtimeImages.motis &&
    existsSync(join(dataRoot, "motis/live/data"))
  )
    throw Error("The MOTIS build record names no MOTIS image that imported this data");
  if (record.service !== opts.serviceId) throw Error("Build record names a different service");
  if (opts.serviceId === "osrm") osrmTransferMetadata(record);
  const runningServices =
    opts.runningServices ?? ((ids: string[]) => runningComposeServicesStrict(ids, opts.rootDir));
  const compatible = async () => {
    if ((await runningServices(buildArtifactSpec(opts.serviceId).consumers)).length)
      throw Error("Prepared data consumers must be stopped before exporting");
    if ((await runtimeImageMismatches(record, opts.rootDir)).length)
      throw Error("Prepared data runtime images differ from this host");
  };
  await compatible();
  const infraDir = repoPaths(opts.rootDir).infraDir;
  // Built files are linked into their consumers by the current generation's plan.
  const consumerLinks = () => {
    const revision = services.currentConfigurationGeneration(infraDir);
    return revision ? control.readGenerationHardlinkPlan(infraDir, revision).plan : [];
  };
  let expectedArtifactFingerprint: string;
  if (record.schemaVersion === 2 && opts.serviceId !== "motis")
    expectedArtifactFingerprint = record.artifactFingerprint;
  else {
    // Legacy records have no retained file digest. An inert first pass derives
    // the exact immutable request; the leased output pass must still match it.
    const inspected = await writeBuildBundle({
      dataRoot,
      serviceId: opts.serviceId,
      record,
      target: new Writable({
        write(_chunk, _encoding, done) {
          done();
        },
      }),
      limits: DEFAULT_ARTIFACT_ARCHIVE_LIMITS,
      signal: cliAcquisitionOptions().signal ?? new AbortController().signal,
      consumerLinks: consumerLinks(),
    });
    expectedArtifactFingerprint = inspected.artifactFingerprint;
  }
  const owner = await openCliArtifactOwner(
    artifactExportOperationSchema.parse({
      kind: "artifactTransfer.export",
      serviceId: opts.serviceId,
      ownerId: "host-cli",
      expectedArtifactFingerprint,
    }),
    opts.rootDir,
  );
  let target: Writable | undefined;
  try {
    await compatible();
    const output =
      opts.bundle === "-"
        ? new Writable({
            write(chunk, encoding, done) {
              process.stdout.write(chunk, encoding, done);
            },
          })
        : createWriteStream(resolveInvocationPath(opts.bundle), { flags: "wx", mode: 0o600 });
    target = output;
    output.on("error", () => undefined);
    const written = await services.withConfigurationGenerationWriter(
      owner.paths.infraDir,
      async () => {
        const revision = services.currentConfigurationGeneration(owner.paths.infraDir);
        const result = await writeBuildBundle({
          dataRoot,
          serviceId: opts.serviceId,
          record,
          target: output,
          limits: DEFAULT_ARTIFACT_ARCHIVE_LIMITS,
          signal: owner.signal,
          consumerLinks: consumerLinks(),
        });
        await compatible();
        if (
          result.artifactFingerprint !== expectedArtifactFingerprint ||
          revision !== services.currentConfigurationGeneration(owner.paths.infraDir)
        )
          throw Error("Prepared export source changed");
        return result;
      },
      owner.signal,
    );
    await settleCliReadOnlyExport(owner);
    return { ...written.manifest, archiveSha256: written.archiveSha256 };
  } catch (error) {
    target?.destroy();
    // A refused export changed no managed file: release the target for a retry.
    await settleCliReadOnlyExport(owner).catch(() => undefined);
    throw error;
  } finally {
    closeCliArtifactOwner(owner);
  }
}

/** OSRM is a third-party image, pinned by the applied Compose generation,
 * outside the release manifest's five first-party images. */
export function appliedOsrmImage(infraDir: string) {
  const revision = services.currentConfigurationGeneration(infraDir);
  if (!revision || !services.readAppliedComposeServiceIds(infraDir, revision).includes("osrm"))
    return undefined;
  const image = services.configurationImageReference(
    readFileSync(services.configurationGenerationComposeFile(infraDir, revision), "utf8"),
    "osrm",
  );
  if (!/@sha256:[a-f0-9]{64}$/.test(image)) throw Error("OSRM requires a digest-pinned image");
  return image;
}

async function runtimeImageMismatches(record: BuildRecord | BuildRecordV2, rootDir?: string) {
  const paths = repoPaths(rootDir);
  if (record.service !== "osrm")
    return sharedRuntimeImageMismatches(record.runtimeImages, paths.root);
  const local = appliedOsrmImage(paths.infraDir);
  if (!local) throw Error("Select OSRM and apply the configuration before transferring a graph");
  const bundle = record.runtimeImages.osrm;
  if (
    !bundle ||
    Object.keys(record.runtimeImages).length !== 1 ||
    Object.keys(record.toolImages).length
  )
    throw Error("Invalid OSRM runtime or tool image bindings");
  if (local !== bundle) return [{ service: "osrm", local, bundle }];
  if (
    record.schemaVersion === 2 &&
    record.formatVersion !== undefined &&
    record.formatVersion !== local
  )
    throw Error("Unsupported OSRM graph format for the applied engine image");
  return [];
}
export interface ImportBuildBundleOptions {
  sha256?: string;
  confirm?: (metadata: ReturnType<typeof osrmTransferMetadata>, digest: string) => Promise<boolean>;
  bundle: string;
  rootDir?: string;
  runningServices: (ids: string[]) => Promise<string[]>;
}
export class ArtifactImportCommittedError extends Error {
  constructor() {
    super(
      "Artifacts were committed, but hardlinks were not applied. Keep consumers stopped; reconcile the current generation before Start.",
    );
  }
}
/** Kept free beyond the unpacked data for records, journals and evidence. */
const IMPORT_SPACE_MARGIN = 64n * 1024n * 1024n;
export async function importBuildBundle(opts: ImportBuildBundleOptions): Promise<BundleManifest> {
  const dataRoot = dataRootFor(opts.rootDir);
  mkdirSync(dataRoot, { recursive: true });
  if (opts.sha256 !== undefined && !/^[a-f0-9]{64}$/i.test(opts.sha256))
    throw Error("--sha256 requires exactly 64 hexadecimal digits");
  return publishPreparedData(opts, async (stagingRoot) => {
    mkdirSync(stagingRoot, { mode: 0o700 });
    const bundle = await validateBuildBundle({
      source:
        opts.bundle === "-" ? process.stdin : createReadStream(resolveInvocationPath(opts.bundle)),
      stagingRoot,
      limits: DEFAULT_ARTIFACT_ARCHIVE_LIMITS,
      signal: cliAcquisitionOptions().signal ?? new AbortController().signal,
      // Refuse before unpacking: the current data stays as the previous generation.
      reservePayload: ({ expandedBytes, entries, requiredBytes = expandedBytes }) => {
        const space = statfsSync(dataRoot, { bigint: true }),
          available = space.bavail * space.bsize;
        // A filesystem without inode counts (btrfs) reports none free.
        const inodesShort = space.files > 0n && space.ffree < BigInt(entries + 64);
        if (available < BigInt(requiredBytes) + IMPORT_SPACE_MARGIN || inodesShort)
          throw Error(
            `Not enough free space on the data filesystem: the import needs ${formatBytes(requiredBytes)} plus ${formatBytes(Number(IMPORT_SPACE_MARGIN))} and ${entries + 64} inodes; ${formatBytes(Number(available))} and ${space.ffree} inodes are free. The current data is kept as the previous generation, so the import frees nothing before it completes.`,
          );
      },
    });
    if (opts.sha256 !== undefined && opts.sha256.toLowerCase() !== bundle.archiveSha256)
      throw Error("Bundle SHA-256 does not match the supplied digest");
    return bundle;
  });
}
export interface RollbackBuildOptions {
  serviceId: string;
  rootDir?: string;
  runningServices: (ids: string[]) => Promise<string[]>;
}
/** Publishes the service's retained previous generation again, the way an
 * import publishes a bundle; the generation it replaces becomes the previous one. */
export async function rollbackBuild(opts: RollbackBuildOptions): Promise<BundleManifest> {
  const dataRoot = dataRootFor(opts.rootDir),
    bundle = previousGenerationBundle(dataRoot, opts.serviceId);
  if (!bundle) throw Error(`No previous ${opts.serviceId} data is kept on this host`);
  return publishPreparedData(opts, async () => bundle, {
    adopt: (stageId) => movePreviousGeneration(dataRoot, opts.serviceId, stageId, "stage"),
    abandon: (stageId) => movePreviousGeneration(dataRoot, opts.serviceId, stageId, "keep"),
  });
}
async function publishPreparedData(
  opts: Pick<ImportBuildBundleOptions, "rootDir" | "runningServices" | "confirm">,
  prepare: (stagingRoot: string) => Promise<ValidatedBuildBundle>,
  /** A rollback moves the retained generation into staging only once it owns the target. */
  retained?: { adopt: (stageId: string) => void; abandon: (stageId: string) => void },
): Promise<BundleManifest> {
  const paths = repoPaths(opts.rootDir),
    dataRoot = dataRootFor(opts.rootDir),
    stageId = randomUUID();
  const stagingRoot = join(dataRoot, `.openmapx-import-${stageId}`);
  let owner: CliArtifactOwner | undefined,
    discard = true,
    settled = false;
  try {
    const bundle = await prepare(stagingRoot);
    const { manifest } = bundle,
      spec = buildArtifactSpec(manifest.service);
    // A previous local generation can predate transferable graphs.
    const preview =
      !retained && manifest.service === "osrm" ? osrmTransferMetadata(manifest) : undefined;
    const compatible = async () => {
      const mismatches = await runtimeImageMismatches(manifest, opts.rootDir);
      if (mismatches.length)
        throw Error(
          `Bundle was built for different runtime images (${mismatches.map((m) => `${m.service}: bundle ${m.bundle}, this host ${m.local}`).join("; ")}). Build and serve from the same OpenMapX revision.`,
        );
      const running = await opts.runningServices(spec.consumers);
      if (running.length)
        throw Error(
          `Refusing to import: ${running.join(", ")} ${running.length === 1 ? "is" : "are"} running. Stop first with openmapx services stop ${running.join(" ")}.`,
        );
    };
    await compatible();
    if (preview && opts.confirm && !(await opts.confirm(preview, bundle.archiveSha256)))
      throw Error("OSRM import was not confirmed. No data was changed.");
    const motisDestination = async (signal?: AbortSignal) => {
      const revision = services.currentConfigurationGeneration(paths.infraDir);
      if (!revision) throw Error("MOTIS import requires a generated destination configuration");
      const config = await dockerCompose(["config", "--format", "json"], opts.rootDir);
      if (config.exitCode !== 0) throw Error("Destination Compose configuration is unavailable");
      const parsed: unknown = JSON.parse(config.stdout);
      if (!parsed || typeof parsed !== "object")
        throw Error("Invalid destination Compose configuration");
      const environment = (parsed as { services?: Record<string, { environment?: unknown }> })
        .services?.["data-manager"]?.environment;
      if (
        environment !== undefined &&
        (!environment || typeof environment !== "object" || Array.isArray(environment))
      )
        throw Error("Invalid data manager environment");
      const env = Object.fromEntries(
        Object.entries(environment ?? {}).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      );
      return {
        rootDir: paths.root,
        infraDir: paths.infraDir,
        stagingDir: join(stagingRoot, "motis/live"),
        configurationRevisionId: revision,
        dataManagerEnvironment: env,
        signal,
      };
    };
    const motisPreview =
      manifest.service === "motis"
        ? await inspectMotisPortableDestination(
            await motisDestination(cliAcquisitionOptions().signal),
          )
        : null;
    const expectedFingerprint = await artifactPublicationFingerprint(dataRoot, manifest.service),
      expectedCurrentRevisionId = services.currentConfigurationGeneration(paths.infraDir);
    const opened = await openCliArtifactOwner(
      {
        kind: "artifactTransfer.import",
        stageId,
        ownerId: "host-cli",
        expectedSha256: bundle.archiveSha256,
        previewFingerprint: control.controlDigest({
          expectedFingerprint,
          expectedCurrentRevisionId,
          archive: bundle.archiveSha256,
        }),
        expectedCurrentRevisionId,
      },
      opts.rootDir,
    );
    owner = opened;
    const transport = dm.createDataManagerTransport({
      baseUrl: dataManagerUrl(),
      authToken: cliDataManagerToken(),
      requestTimeoutMs: 15000,
      maxJsonBytes: 65536,
    });
    const requireCoordinator = async () => {
      if (
        owner?.hardlinks?.plan.length &&
        !dm.unwrapDataManagerResponse(await dm.getStatus({ transport, signal: owner.signal })).ok
      )
        throw Error("Data manager must already be running to apply imported hardlinks");
    };
    await requireCoordinator();
    assertCliExecutionAvailable();
    discard = false;
    const materializeMotis = motisPreview
      ? async () => {
          const capacity = statfsSync(dataRoot, { bigint: true });
          if (
            capacity.bavail * capacity.bsize < BigInt(64 * 1024 * 1024 + 1024 ** 3) ||
            (capacity.files > 0n && capacity.ffree < 64n)
          )
            throw Error("Insufficient destination capacity for MOTIS materialization");
          return (
            await materializeMotisPortableDestination({
              ...(await motisDestination(opened.signal)),
              expectedFingerprint: motisPreview.fingerprint,
              archiveFingerprint: bundle.artifactFingerprint,
            })
          ).materialization;
        }
      : undefined;
    let adopted = false,
      failure: unknown,
      result: ArtifactFilePublicationResult;
    try {
      retained?.adopt(stageId);
      adopted = true;
      result = await publishValidatedBuild({
        bundle,
        materializeMotis,
        stagingRoot,
        stageId,
        dataRoot,
        authority: opened.authority,
        lease: opened.lease,
        expectedFingerprint,
        signal: opened.signal,
        beforePublication: async () => {
          await compatible();
          await requireCoordinator();
          if (
            motisPreview &&
            (await inspectMotisPortableDestination(await motisDestination(opened.signal)))
              .fingerprint !== motisPreview.fingerprint
          )
            throw Error("MOTIS destination changed before publication");
          return () => {};
        },
      });
    } catch (error) {
      // A failure before the publication's first move changed no live path.
      if (await control.executionEffectStarted(opened.authority).catch(() => true)) throw error;
      failure = error;
      result = { outcome: "not_committed", reason: "failed", cleanupFailed: false };
    }
    if (result.outcome !== "committed") {
      await settleCliArtifactOwner(owner, result);
      settled = true;
      discard = !result.cleanupFailed && !retained;
      if (adopted) retained?.abandon(stageId);
      throw Error(
        `Prepared artifacts were not committed (${result.reason}${failure instanceof Error ? `: ${failure.message}` : ""}); existing data was preserved.`,
        { cause: failure },
      );
    }
    let followUp: "complete" | "failed" = "complete";
    if (owner.hardlinks) {
      const revisionId = owner.hardlinks.revisionId;
      try {
        await services.withConfigurationGenerationWriter(
          paths.infraDir,
          () =>
            control.applyGenerationLinks({
              infraDir: paths.infraDir,
              revisionId,
              transport,
              issuer: opened.authority.execution,
              leaseId: opened.lease.leaseId,
              signal: opened.signal,
            }),
          owner.signal,
        );
      } catch (error) {
        // An application data-manager never answered for keeps the import's
        // lease held until the operator resolves it.
        let cause = error;
        while (cause instanceof services.ConfigurationGenerationError && cause.cause)
          cause = cause.cause;
        if (cause instanceof control.GenerationLinkUnknown)
          throw Error(
            "Artifacts committed; data-manager did not report whether it applied the hardlink plan. Check `openmapx control status`, then resolve the import's operation.",
            { cause },
          );
        followUp = "failed";
      }
    }
    await settleCliArtifactOwner(owner, { ...result, followUp });
    settled = true;
    discard = !result.cleanupFailed;
    if (followUp === "failed") throw new ArtifactImportCommittedError();
    return manifest;
  } catch (error) {
    if (owner && discard && !settled) {
      await settleCliArtifactOwner(owner, {
        outcome: "not_committed",
        reason: "failed",
        cleanupFailed: false,
      });
      settled = true;
    }
    throw error;
  } finally {
    if (owner) closeCliArtifactOwner(owner);
    if (discard) rmSync(stagingRoot, { recursive: true, force: true });
  }
}
