/**
 * What a checked release cannot run among the installed community services
 * and integrations, read on the host from the operations agent's own records,
 * as the agent compares them for the Updates page
 * (`apps/ops-agent/src/configuration-release-preflight.ts`). It informs and
 * gates nothing: a record or manifest that cannot be read is left out.
 */
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_PROTOCOL_NUMBER_LENGTH } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";

const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_LISTED = 512;

export const EXTENSION_COMPATIBILITY_UNKNOWN =
  "This build does not say which extension versions it supports, so OpenMapX cannot check your installed extensions in advance. Incompatible code stays unloaded. Services keep running until you disable the extension on the host.";

export interface ReleaseIncompatibility {
  extensionId: string | null;
  kind: "service" | "integration";
  id: string;
  reason: "platform" | "webPlatform";
  required: string;
}

type InstalledRequirement = services.ComponentRequirement & { extensionId: string | null };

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

/**
 * Each recorded manifest of a repository the loader set aside, from the side
 * its checkout holds, each read again and counted only with its recorded
 * digest; a side with any manifest that does not match counts for nothing.
 */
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
 * What every installed community service and integration declares: the
 * loaded services, the repositories the loader set aside because the release
 * this runs in cannot run them, and every recorded integration. A manifest
 * counts only with a digest its record accepts.
 */
function installedRequirements(rootDir: string): InstalledRequirement[] {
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
        // Unreadable now; the next check reads it again.
      }
    }
  } catch {
    // The agent reports an unreadable store elsewhere.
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
 * The installed services and integrations `manifest`'s release could not
 * run; null when the manifest publishes no protocol numbers, so the answer is
 * unknown rather than "compatible".
 */
export function releaseIncompatibilities(
  rootDir: string,
  manifest: services.ReleaseManifest,
): ReleaseIncompatibility[] | null {
  const protocols = services.releaseExtensionProtocols(manifest);
  if (!protocols) return null;
  return installedRequirements(rootDir)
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
    .slice(0, MAX_LISTED);
}

/** What `update apply` prints about extensions before it changes anything; nothing when all can run. */
export function extensionCompatibilityLines(
  incompatible: readonly ReleaseIncompatibility[] | null,
): string[] {
  if (incompatible === null) return [EXTENSION_COMPATIBILITY_UNKNOWN];
  if (incompatible.length === 0) return [];
  const names = [...new Set(incompatible.map((entry) => entry.extensionId ?? entry.id))];
  return [
    `After this update, OpenMapX will hold back ${names.length === 1 ? "1 extension" : `${names.length} extensions`} that this release cannot run: ${names.join(", ")}. Update or remove them first, or continue and update them once compatible versions exist.`,
    ...incompatible.map(
      (entry) =>
        `${entry.extensionId ?? entry.id} ${entry.kind} ${entry.id} needs ${entry.reason} ${entry.required}`,
    ),
  ];
}
