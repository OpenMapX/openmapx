import {
  BackupTargetNotSetUp,
  type BackupTargetProvider,
} from "@openmapx/integration-framework/backup-target";

/**
 * The off-host backup targets built-in integrations registered through
 * `ctx.backupTargets`. One provider per integration, so the target id is the
 * integration id; version 1 has one target kind and so at most one target.
 */

export const ONLY_ONE_BACKUP_TARGET_MESSAGE = "Only one backup target is supported";
export const NO_BACKUP_TARGET_MESSAGE = "No backup target is enabled";

/** The loaded integration a provider belongs to, read live: setup can still fail after registering. */
export interface BackupTargetOwner {
  readonly isBuiltIn: boolean;
  readonly enabled: boolean;
}

interface Registration {
  id: string;
  provider: BackupTargetProvider;
}

// Keyed by the owning integration generation, in registration order, so a
// reload's new generation wins as soon as it registers and the generation it
// replaces removes only its own registration when it shuts down.
const registrations = new Map<BackupTargetOwner, Registration>();

/** Registers an integration generation's provider, replacing its earlier one; another integration's is refused. */
export function registerBackupTargetProvider(
  integrationId: string,
  provider: BackupTargetProvider,
  owner: BackupTargetOwner,
): void {
  for (const registered of registrations.values())
    if (registered.id !== integrationId) throw new Error(ONLY_ONE_BACKUP_TARGET_MESSAGE);
  registrations.delete(owner);
  registrations.set(owner, { id: integrationId, provider });
}

/** Removes the registration of this integration generation. */
export function unregisterBackupTargetProvider(
  integrationId: string,
  owner: BackupTargetOwner,
): void {
  if (registrations.get(owner)?.id === integrationId) registrations.delete(owner);
}

/** The newest registration of an enabled built-in integration; at most one integration in version 1. */
export function activeBackupTarget(): { id: string; provider: BackupTargetProvider } | null {
  for (const [owner, { id, provider }] of [...registrations].reverse())
    if (owner.isBuiltIn && owner.enabled) return { id, provider };
  return null;
}

/**
 * Why the target cannot copy yet, as the refusal its operations fail with, or
 * null when it is set up. A provider whose answer cannot be read counts as set
 * up, so its operations report what is wrong.
 */
export function targetNotSetUp(provider: BackupTargetProvider): BackupTargetNotSetUp | null {
  try {
    const refusal = provider.notSetUp?.() ?? null;
    return refusal instanceof BackupTargetNotSetUp ? refusal : null;
  } catch {
    return null;
  }
}
