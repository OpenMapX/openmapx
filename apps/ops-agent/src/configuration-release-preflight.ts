/** Resolve public release inputs from the agent's manifest cache. This is a
 * read-only preflight, not target ownership or permission to pull. */
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_PROTOCOL_NUMBER_LENGTH } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import {
  type ConfigurationReleaseSnapshot,
  configurationReleaseSnapshotSchema,
} from "../../../packages/core/src/build-artifacts/configuration-release-snapshot";
import { inspectConfigurationReleaseDownloads } from "./configuration-release-downloads";
import { inspectConfigurationReleaseImages } from "./configuration-release-images";
import type { DockerRuntimeOptions } from "./docker-runtime";

/**
 * Enforces the release ordering, upgrade floor and database schema guards
 * before pulling images or preparing a release update. Raises
 * `ReleaseRefusedError` (`release_refused`) on any refusal.
 */
export async function assertReleaseApplicable(
  infraDir: string,
  selection: { releaseId: string; manifestDigest: string },
  options: {
    execFile?: NonNullable<DockerRuntimeOptions["execFile"]>;
    signal?: AbortSignal;
    readFingerprint?: typeof services.readDatabaseFingerprint;
  } = {},
): Promise<services.CheckedConfigurationRelease> {
  options.signal?.throwIfAborted();
  // A cached manifest is named by its digest, so it cannot change under this read.
  const checked = services.readCheckedConfigurationRelease(
    infraDir,
    selection,
    services.readAppliedReleaseSelection(infraDir),
  );
  const applied = services.readAppliedRelease(infraDir);
  if (!applied) return checked;
  const staticRefusal = services.releaseRefusal({
    current: applied,
    candidate: checked,
    fingerprint: null,
  });
  if (staticRefusal) throw new services.ReleaseRefusedError(staticRefusal);
  let fingerprint: services.DatabaseFingerprint | null = null;
  try {
    if (options.readFingerprint) {
      fingerprint = await options.readFingerprint(infraDir, {
        retryForMs: 0,
        signal: options.signal,
      });
    } else if (options.execFile) {
      const execFile = options.execFile;
      fingerprint = await services.readDatabaseFingerprint(infraDir, {
        retryForMs: 0,
        signal: options.signal,
        run: async (args, runOptions) => {
          const composePrefix = services.stackComposeArgs({
            infraDir,
            composePath: services.currentConfigurationFile(
              infraDir,
              services.GENERATED_COMPOSE_FILE,
            ),
          });
          const result = await execFile("docker", [...composePrefix, ...args], {
            signal: runOptions.signal ?? AbortSignal.timeout(5_000),
            timeout: 5_000,
            maxBuffer: 1024 * 1024,
          });
          return { stdout: result.stdout };
        },
      });
    } else {
      fingerprint = await services.readDatabaseFingerprint(infraDir, {
        retryForMs: 0,
        signal: options.signal,
      });
    }
  } catch {
    fingerprint = null;
  }
  const refusal = services.releaseRefusal({
    current: applied,
    candidate: checked,
    fingerprint,
  });
  if (refusal) throw new services.ReleaseRefusedError(refusal);
  return checked;
}

export async function preflightConfigurationRelease(input: {
  infraDir: string;
  selection: { releaseId: string; manifestDigest: string };
  execFile: NonNullable<DockerRuntimeOptions["execFile"]>;
  signal: AbortSignal;
}) {
  input.signal.throwIfAborted();
  const channel = services.releaseSelection();
  if (channel.kind === "local") throw new services.ReleaseChannelDisabledError();
  const release = await assertReleaseApplicable(input.infraDir, input.selection, {
      execFile: input.execFile,
      signal: input.signal,
    }),
    downloads = await inspectConfigurationReleaseDownloads({
      release,
      execFile: input.execFile,
      signal: input.signal,
    });
  return configurationReleaseSnapshotSchema.parse({
    version: 1,
    releaseId: release.releaseId,
    manifestDigest: release.manifestDigest,
    imagePrefix: channel.imagePrefix,
    canonicalManifest: services.canonicalReleaseManifest(release.manifest),
    serviceImages: release.serviceImages,
    downloads,
  });
}

/** Re-checks a release that maintenance already froze, without the registry.
 * It confirms the channel still matches the snapshot and that every pinned
 * image is on the host, so an outage that starts after the images were
 * downloaded cannot fail a maintenance already in progress. */
export async function verifyFrozenConfigurationRelease(input: {
  selection: { releaseId: string; manifestDigest: string };
  frozen: ConfigurationReleaseSnapshot;
  execFile: NonNullable<DockerRuntimeOptions["execFile"]>;
  signal: AbortSignal;
}) {
  const frozen = configurationReleaseSnapshotSchema.parse(input.frozen);
  if (
    frozen.releaseId !== input.selection.releaseId ||
    frozen.manifestDigest !== input.selection.manifestDigest
  )
    throw Error("Frozen release does not match the selection");
  input.signal.throwIfAborted();
  const channel = services.releaseSelection();
  if (channel.kind === "local" || channel.imagePrefix !== frozen.imagePrefix)
    throw Error("The configured release repository changed after the release was frozen");
  await inspectConfigurationReleaseImages({
    downloads: frozen.downloads,
    execFile: input.execFile,
    signal: input.signal,
  });
  return frozen;
}

/** The installed components a checked release cannot run, by the protocol numbers it publishes. */
export interface ReleaseExtensionCompatibility {
  protocols: services.HostPlatformVersions;
  incompatible: Array<{
    extensionId: string | null;
    kind: "service" | "integration";
    id: string;
    reason: "platform" | "webPlatform";
    required: string;
  }>;
}

type InstalledRequirement = services.ComponentRequirement & { extensionId: string | null };

const MAX_LISTED_INCOMPATIBILITIES = 512;
const MAX_MANIFEST_BYTES = 1024 * 1024;

/** A regular file's bytes, or null when it is anything else or cannot be read. */
function readManifestBytes(path: string): Buffer | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const metadata = fstatSync(fd);
    if (!metadata.isFile() || metadata.size > MAX_MANIFEST_BYTES) return null;
    return readFileSync(fd);
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** The JSON object in `bytes` when their digest is one the record accepts. */
function recordedObject(
  bytes: Buffer | null,
  accepted: (digest: string) => boolean,
): Record<string, unknown> | null {
  if (!bytes || !accepted(services.manifestSha256(bytes))) return null;
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const declared = (value: unknown) => (typeof value === "string" ? value : "");

/** Each recorded manifest of a repository the loader set aside, from the side its checkout holds. */
function setAsideServiceRequirements(
  community: string,
  entry: services.IncompatibleCommunityRepository,
): InstalledRequirement[] {
  const record = services.readCommunityRepositoryRecord(community, entry.repository);
  if (!record) return [];
  const checkout = join(community, entry.repository);
  for (const manifests of [record.manifests, record.pending?.next.manifests]) {
    if (!manifests) continue;
    const found: InstalledRequirement[] = [];
    for (const { path, sha256 } of manifests) {
      const manifest = recordedObject(
        readManifestBytes(join(checkout, ...(path === "" ? [] : path.split("/")), "service.json")),
        (digest) => digest === sha256,
      );
      if (!manifest || typeof manifest.id !== "string") break;
      found.push({
        kind: "service",
        id: manifest.id,
        platform: declared(manifest.platform),
        extensionId: entry.extensionId,
      });
    }
    if (found.length === manifests.length) return found;
  }
  return [];
}

/**
 * What every installed community service and integration declares, read from
 * the agent's own records only. A record or manifest that cannot be read is
 * left out without an error: this listing informs an administrator and gates
 * nothing.
 */
export function installedComponentRequirements(rootDir: string): InstalledRequirement[] {
  const infraDir = join(rootDir, "infra", "docker");
  const { community, customIntegrations } = services.agentStatePaths(infraDir);
  const requirements: InstalledRequirement[] = [];
  try {
    const state = services.loadRecordedCommunityState(rootDir);
    for (const { service } of state.services)
      requirements.push({
        kind: "service",
        id: service.manifest.id,
        platform: declared((service.manifest as { platform?: unknown }).platform),
        extensionId: service.extension?.id ?? null,
      });
    for (const entry of state.incompatible) {
      try {
        requirements.push(...setAsideServiceRequirements(community, entry));
      } catch {
        // Unreadable now; the next inspection reads it again.
      }
    }
  } catch {
    // The store refuses to load; the agent reports that elsewhere.
  }
  let records: services.IntegrationRecordsReading["records"];
  try {
    records = services.readIntegrationRecords(infraDir).records;
  } catch {
    return requirements;
  }
  for (const [id, record] of records) {
    const accepted = services.acceptedManifestDigests(record);
    const manifest = recordedObject(
      readManifestBytes(join(customIntegrations, id, "manifest.json")),
      (digest) => accepted.has(digest),
    );
    if (!manifest) continue;
    const frontend = manifest.frontend as { entry?: unknown } | undefined;
    requirements.push({
      kind: "integration",
      id,
      platform: declared(manifest.platform),
      ...(frontend && typeof frontend === "object" && frontend.entry
        ? { webPlatform: declared(manifest.webPlatform) }
        : {}),
      extensionId: record.extensionId,
    });
  }
  return requirements;
}

/**
 * The installed components `manifest`'s release could not run; null when the
 * manifest publishes no protocol numbers, as a channel build does, so the
 * answer is unknown rather than "compatible".
 */
export function inspectReleaseExtensionCompatibility(input: {
  rootDir: string;
  manifest: services.ReleaseManifest;
}): ReleaseExtensionCompatibility | null {
  const protocols = services.releaseExtensionProtocols(input.manifest);
  if (!protocols) return null;
  const incompatible = installedComponentRequirements(input.rootDir)
    .flatMap(({ extensionId, ...requirement }) =>
      services.incompatibleRequirements([requirement], protocols).map((entry) => ({
        extensionId,
        kind: entry.kind === "integration" ? ("integration" as const) : ("service" as const),
        id: entry.id,
        reason: entry.reason,
        // A malformed declaration is never met; only its start is shown.
        required: entry.required.slice(0, MAX_PROTOCOL_NUMBER_LENGTH),
      })),
    )
    .slice(0, MAX_LISTED_INCOMPATIBILITIES);
  return { protocols, incompatible };
}
