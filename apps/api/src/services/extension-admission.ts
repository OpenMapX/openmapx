/**
 * What every extension install or update is admitted on, wherever it is asked
 * for: the extension resolved from a trusted catalogue entry or a direct
 * manifest, the revocation feed and platform checks that deny it, and the
 * refusals of a review and of the settings entered with it. The jobs check
 * again before they change anything.
 */
import type { AdminExtensionPreviewRequest } from "@openmapx/core/api-contracts";
import type { services as coreServices } from "@openmapx/core/server";
import { criticalAdvisoryFor } from "./extension-critical-advisory";
import { type ExtensionRefusalCode, REVOCATION_UNVERIFIED_MESSAGE } from "./extension-errors";
import { extensionSettingValueProblems } from "./extension-settings";
import { directInstallSource } from "./extension-state";
import {
  type ExtensionCatalogEntry,
  getExtensionCatalogEntry,
  getKillSwitch,
  isExtensionCompatible,
  type KillSwitch,
  normalizeExtensionLocator,
  resolveDirectExtensionManifest,
  resolveExtensionManifest,
} from "./extension-store";
import { ExtensionStoreError } from "./extension-store-error";

export class ExtensionInstallRequestError extends Error {
  constructor(
    message: string,
    readonly code?: ExtensionRefusalCode,
  ) {
    super(message);
  }
}

/** A refusal's answer: a stable code where there is one, and the reason. */
interface RefusalBody {
  code?: string;
  error: string;
}

/**
 * Admission asks the revocation feed on every request; the store's lists
 * accept a copy up to an hour old. Either way the stored copy denies when the
 * feed cannot be read.
 */
export const ADMISSION_READ = { maxAgeMs: 0 };

function assertListed(id: string, kill: KillSwitch): void {
  if (kill.unverified)
    throw new ExtensionInstallRequestError(
      REVOCATION_UNVERIFIED_MESSAGE,
      "EXTENSION_REVOCATION_UNVERIFIED",
    );
  if (kill.removed.has(id))
    throw new ExtensionInstallRequestError("Extension delisted", "EXTENSION_REVOKED");
}

function assertVersionAdmitted(entry: ExtensionCatalogEntry, kill: KillSwitch): void {
  if (criticalAdvisoryFor(kill, entry.id, entry.version))
    throw new ExtensionInstallRequestError("Extension flagged critical", "EXTENSION_REVOKED");
  if (!isExtensionCompatible(entry))
    throw new ExtensionInstallRequestError(
      "Extension requires a newer platform version",
      "EXTENSION_PLATFORM_UNSUPPORTED",
    );
}

/** A manifest admitted by what it says itself, whatever selected it or listed it before. */
function assertManifestAdmitted(manifest: coreServices.ExtensionManifest, kill: KillSwitch): void {
  assertListed(manifest.id, kill);
  assertVersionAdmitted(
    {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      minPlatform: manifest.platform,
      minWebPlatform: manifest.webPlatform,
    },
    kill,
  );
}

/**
 * The refusal of values their target fields refuse, as every route that
 * takes extension settings answers it: each key with its reason, never the
 * value.
 */
export function settingValueRefusal(
  manifest: coreServices.ExtensionManifest,
  values: Record<string, string>,
  services: ReadonlyMap<string, coreServices.ServiceManifest>,
  integrations: ReadonlyMap<string, { configSchema?: Record<string, unknown> }>,
): RefusalBody | null {
  const problems = extensionSettingValueProblems(manifest, values, services, integrations);
  return problems.length > 0
    ? {
        code: "INVALID_EXTENSION_SETTING",
        error: problems.map(({ key, reason }) => `Setting "${key}": ${reason}`).join("; "),
      }
    : null;
}

function catalogSource(entry: ExtensionCatalogEntry) {
  if (!entry.catalogUrl)
    throw new ExtensionInstallRequestError("The catalog source is missing. Refresh the catalog.");
  const catalogUrl = normalizeExtensionLocator(entry.catalogUrl);
  return {
    sourceUrl: entry.manifest ? normalizeExtensionLocator(entry.manifest) : catalogUrl,
    catalogUrl,
  };
}

/** An extension resolved for review: its manifest, where it came from and the trust that source carries. */
export interface ResolvedExtensionRequest {
  manifest: coreServices.ExtensionManifest;
  sourceUrl?: string;
  catalogUrl?: string;
  sourceTrust: "verified" | "community";
  catalogChangelog?: string;
}

/**
 * A catalogue entry the revocation feed and the platform admit, resolved to
 * its validated manifest. The trust is the catalogue's, never a caller's. The
 * manifest can be newer than the entry's cached version, so it is checked too.
 */
export async function resolveCatalogEntry(
  entry: ExtensionCatalogEntry,
  kill: KillSwitch,
): Promise<ResolvedExtensionRequest> {
  assertListed(entry.id, kill);
  if (!entry.versionFromManifest) assertVersionAdmitted(entry, kill);
  const manifest = await resolveExtensionManifest(entry);
  assertManifestAdmitted(manifest, kill);
  return {
    manifest,
    ...catalogSource(entry),
    sourceTrust: entry.trust === "verified" ? "verified" : "community",
    ...(entry.changelog ? { catalogChangelog: entry.changelog } : {}),
  };
}

async function resolveDirectInstall(manifestUrl: string): Promise<ResolvedExtensionRequest> {
  const sourceUrl = normalizeExtensionLocator(manifestUrl);
  const manifest = await resolveDirectExtensionManifest(sourceUrl);
  assertManifestAdmitted(manifest, await getKillSwitch(ADMISSION_READ));
  return { manifest, sourceUrl, sourceTrust: "community" };
}

/**
 * The extension a review, install or update asks for. An ID names the entry a
 * catalogue offers or, without one, the extension installed from a manifest
 * URL, which only that URL can update.
 */
export async function resolveInstallRequest(
  body: AdminExtensionPreviewRequest,
): Promise<ResolvedExtensionRequest> {
  if (body.id) {
    const entry = await getExtensionCatalogEntry(body.id);
    if (entry) return resolveCatalogEntry(entry, await getKillSwitch(ADMISSION_READ));
    const source = directInstallSource(body.id);
    if (!source) throw new ExtensionInstallRequestError("Extension not found");
    const resolved = await resolveDirectInstall(source);
    if (resolved.manifest.id !== body.id) throw new ExtensionStoreError("id_mismatch");
    return resolved;
  }
  if (body.manifestUrl) return resolveDirectInstall(body.manifestUrl);
  throw new ExtensionInstallRequestError("Either `id` or `manifestUrl` is required");
}
