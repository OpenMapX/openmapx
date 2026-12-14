import type { AdminBackupStatus } from "@openmapx/core/api-contracts";
import { services } from "@openmapx/core/server";

export const BACKUP_RECIPIENT_GUIDANCE =
  "Set BACKUP_RECIPIENTS in infra/docker/.env on the host to one or more valid age public keys of the same kind.";

/** Only "on" permits exports. Empty and unavailable host settings remain distinct in status. */
export function backupExportEncryption(
  recipients: readonly string[] | null | undefined,
): AdminBackupStatus["encryption"] {
  if (!recipients) return null;
  if (!recipients.length) return "off";
  return services.isWritableRecipientList(recipients) ? "on" : "unsupported";
}

/** Inventory is a preflight only. The agent reads and validates the host keys again at open. */
export function backupExportRefusal(
  recipients: readonly string[] | null | undefined,
  outcome: string,
): string | null {
  const problem = recipients
    ? services.unusableRecipientsMessage(recipients, outcome)
    : `Backup recipients are unknown, so ${outcome}.`;
  if (problem === null) return null;
  return `${problem}${problem.endsWith(".") ? "" : "."} ${BACKUP_RECIPIENT_GUIDANCE}`;
}
