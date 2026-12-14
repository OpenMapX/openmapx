/**
 * The off-host target as the Backups page shows it: its name, this instance's
 * copies on it, the expiry rule the bucket needs and whether the last check
 * found it, copies only a removed key opens, sidecars that cannot be read,
 * and the last copy and retention run. Everything comes from the cached
 * listing, the request's inventory and stored job rows; a page read never
 * probes the target beyond the listing.
 */
import type { AdminBackupStatus, AdminServiceBackups } from "@openmapx/core/api-contracts";
import { services } from "@openmapx/core/server";
import type { BackupTargetProvider } from "@openmapx/integration-framework/backup-target";
import { backupExportEncryption } from "../backup-export";
import type { BackupInventory } from "../backup-inventory";
import { readLastCopyRun } from "../backup-job-reads";
import { readBackupInventory } from "../backup-status";
import { matchesCopy, readTargetListing, type TargetListing } from "./listing";
import { activeBackupTarget } from "./registry";
import { readTargetRuns } from "./retention";

/** How long a page read waits for a listing that is not cached before it answers `pending`. */
export const TARGET_LISTING_WAIT_MS = 5_000;
const DAY_MS = 86_400_000;
const ERROR_MAX_LENGTH = 512;

export type TargetListingRead =
  | { state: "listed"; listing: TargetListing }
  | { state: "pending" }
  | { state: "failed"; error: string };

export interface TargetView {
  id: string;
  label: string;
  prefix: string | null;
  read: TargetListingRead;
}

export type OffHostStatus = Pick<
  AdminBackupStatus,
  "newestOffHostCopyAt" | "encryption" | "target"
>;

function messageOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return (text || "The target could not be listed").slice(0, ERROR_MAX_LENGTH);
}

function labelOf(id: string, provider: BackupTargetProvider): string {
  try {
    return provider.label();
  } catch {
    return id;
  }
}

function prefixOf(provider: BackupTargetProvider): string | null {
  try {
    return provider.prefix?.() ?? null;
  } catch {
    return null;
  }
}

/**
 * The enabled target and how far its listing got, or null without a target.
 * A listing that is not cached and takes longer than `waitMs` reads as
 * `pending`; it keeps running and answers the next read from the cache.
 */
export async function readTargetView(
  options: { waitMs?: number; inventory?: BackupInventory | null } = {},
): Promise<TargetView | null> {
  const target = activeBackupTarget();
  if (!target) return null;
  const info = {
    id: target.id,
    label: labelOf(target.id, target.provider),
    prefix: prefixOf(target.provider),
  };
  if (options.inventory === null) {
    return {
      ...info,
      read: {
        state: "failed",
        error: "The backup inventory is unavailable, so copies cannot be listed",
      },
    };
  }
  const listed = readTargetListing({ inventory: options.inventory }).then(
    (listing): TargetListingRead =>
      listing === null
        ? { state: "failed", error: "No backup target is enabled" }
        : { state: "listed", listing },
    (error: unknown): TargetListingRead => ({ state: "failed", error: messageOf(error) }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<TargetListingRead>((resolve) => {
    timer = setTimeout(
      () => resolve({ state: "pending" }),
      options.waitMs ?? TARGET_LISTING_WAIT_MS,
    );
    timer.unref?.();
  });
  try {
    return {
      ...info,
      read: await Promise.race([listed, waited]),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** A local name may have been reused since the target copy was written. */
export function copiedNames(
  view: TargetView | null,
  backups: BackupInventory["backups"],
): Set<string> {
  const copied = new Set<string>();
  if (view?.read.state !== "listed") return copied;
  const local = new Map(backups.map((entry) => [entry.backupId, entry]));
  for (const sidecar of view.read.listing.sidecars) {
    const backup = local.get(sidecar.name);
    if (backup && matchesCopy(backup, sidecar)) copied.add(sidecar.name);
  }
  return copied;
}

/** When the instance deletes a copy: its own expiry or its creation plus the retention, whichever is earlier. */
function copyExpiry(sidecar: services.BackupSidecar, retentionDays: number | null): number {
  const own = Date.parse(sidecar.expiresAt);
  if (retentionDays === null) return own;
  return Math.min(own, Date.parse(sidecar.createdAt) + retentionDays * DAY_MS);
}

/** The target and this instance's copies for the backup list; null without a target. */
export function targetCopies(
  view: TargetView | null,
  inventory: { retentionDays: number | null } | null,
): AdminServiceBackups["target"] {
  if (!view) return null;
  const retentionDays = inventory?.retentionDays ?? null;
  const { read } = view;
  return {
    id: view.id,
    label: view.label,
    state: read.state,
    error: read.state === "failed" ? read.error : null,
    copies:
      read.state === "listed"
        ? read.listing.sidecars.map((sidecar) => ({
            name: sidecar.name,
            createdAt: sidecar.createdAt,
            expiresAt: new Date(copyExpiry(sidecar, retentionDays)).toISOString(),
            scope: sidecar.scope,
            purpose: services.backupPurposeOf(sidecar.labels),
            sizeBytes: sidecar.payload.sizeBytes,
            encrypted: sidecar.payload.encrypted,
          }))
        : [],
  };
}

/**
 * The copies that only a recipient no longer configured can open, and when
 * the last of them expires; null when there are none or the configured
 * recipients are not known.
 */
function copiesNeedingRemovedKey(
  sidecars: readonly services.BackupSidecar[],
  recipients: readonly string[] | null,
  retentionDays: number | null,
): { count: number; until: string } | null {
  if (recipients === null) return null;
  const configured = new Set(recipients);
  const stranded = sidecars.filter(
    (sidecar) =>
      sidecar.payload.encrypted &&
      !sidecar.payload.recipients.some((recipient) => configured.has(recipient)),
  );
  if (stranded.length === 0) return null;
  const until = Math.max(...stranded.map((sidecar) => copyExpiry(sidecar, retentionDays)));
  return { count: stranded.length, until: new Date(until).toISOString() };
}

/**
 * The off-host fields of the backup status. Never throws: what cannot be read
 * is stated as unknown. Keep failures visible even when listing fails; a
 * historical success needs a matching complete pair.
 */
export async function readOffHostStatus(
  inventoryRead = readBackupInventory({ maxAgeMs: 0 }),
): Promise<OffHostStatus> {
  const inventory = await inventoryRead.catch(() => null);
  const view = await readTargetView({ inventory });
  const recipients = inventory?.recipients ?? null;
  const encryption = backupExportEncryption(recipients);
  if (!view) return { newestOffHostCopyAt: null, encryption, target: null };
  const [lastCopy, targetRun] = await Promise.all([
    readLastCopyRun().catch(() => null),
    readTargetRuns()
      .then((runs) => runs.find((run) => run.targetId === view.id) ?? null)
      .catch(() => null),
  ]);
  const retentionDays = inventory?.retentionDays ?? null;
  const listing = view.read.state === "listed" ? view.read.listing : null;
  return {
    newestOffHostCopyAt: listing?.sidecars[0]?.createdAt ?? null,
    encryption,
    target: {
      id: view.id,
      label: view.label,
      prefix: view.prefix,
      state: view.read.state,
      error: view.read.state === "failed" ? view.read.error : null,
      copyCount: listing ? listing.sidecars.length : null,
      lifecycleRule: listing?.lifecycleRule ?? "unchecked",
      refusal: listing?.refusal ?? null,
      expiryDays: retentionDays === null ? null : retentionDays + 1,
      copiesNeedingRemovedKey: listing
        ? copiesNeedingRemovedKey(listing.sidecars, recipients, retentionDays)
        : null,
      unreadable: listing?.unreadable ?? [],
      // A historical job may have succeeded with a plaintext or incomplete pair.
      lastCopy:
        lastCopy?.outcome === "succeeded" &&
        !listing?.sidecars.some((sidecar) => sidecar.name === lastCopy.name)
          ? null
          : lastCopy,
      lastRetention: targetRun
        ? { at: targetRun.finishedAt, ok: targetRun.ok, error: targetRun.error }
        : null,
    },
  };
}
