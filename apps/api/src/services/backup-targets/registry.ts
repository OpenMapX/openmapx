import type { BackupTargetProvider } from "@openmapx/integration-framework/backup-target";

/**
 * The off-host backup targets built-in integrations registered through
 * `ctx.backupTargets`. One provider per integration, so the target id is the
 * integration id; version 1 has one target kind and so at most one target.
 */

export const ONLY_ONE_BACKUP_TARGET_MESSAGE = "Only one backup target is supported";

/** The loaded integration a provider belongs to, read live: setup can still fail after registering. */
export interface BackupTargetOwner {
  readonly isBuiltIn: boolean;
  readonly enabled: boolean;
}

interface Registration {
  id: string;
  provider: BackupTargetProvider;
  owner: BackupTargetOwner | null;
}

// Keyed by the owning integration generation, so a reload's new generation
// and the one it replaces each remove only their own registration.
const registrations = new Map<BackupTargetOwner | string, Registration>();

/**
 * Registers an integration's provider, replacing the same owner's earlier
 * one; another integration's is refused. Without its `owner` it is never the
 * active target.
 */
export function registerBackupTargetProvider(
  integrationId: string,
  provider: BackupTargetProvider,
  owner?: BackupTargetOwner,
): void {
  for (const registered of registrations.values())
    if (registered.id !== integrationId) throw new Error(ONLY_ONE_BACKUP_TARGET_MESSAGE);
  registrations.set(owner ?? integrationId, { id: integrationId, provider, owner: owner ?? null });
}

/** Removes the integration's registrations, or with `owner` only that owner's. */
export function unregisterBackupTargetProvider(
  integrationId: string,
  owner?: BackupTargetOwner,
): void {
  for (const [key, registered] of registrations)
    if (registered.id === integrationId && (owner === undefined || registered.owner === owner))
      registrations.delete(key);
}

/** The enabled built-in integration with a registered provider; at most one in version 1. */
export function activeBackupTarget(): { id: string; provider: BackupTargetProvider } | null {
  for (const { id, provider, owner } of registrations.values())
    if (owner?.isBuiltIn && owner.enabled) return { id, provider };
  return null;
}
