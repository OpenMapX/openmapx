/**
 * The grammar of backup recipients: age v1 X25519 public keys (`age1…`, bech32
 * without its checksum checked here), at most eight. Kept apart from the
 * encryption streams so the platform configuration schema, which browsers
 * load too, does not pull in the age implementation.
 */

/** One X25519 recipient; post-quantum, tag and plugin recipients do not match. */
export const AGE_RECIPIENT_PATTERN = /^age1[02-9ac-hj-np-z]{58}$/;
export const MAX_BACKUP_RECIPIENTS = 8;
export const BACKUP_RECIPIENTS_ENV = "BACKUP_RECIPIENTS";

/**
 * The comma-separated host variable as a list: entries trimmed, an empty or
 * blank value meaning none. Refuses an entry outside the grammar, an empty
 * entry and more than eight entries. The message names the variable and the
 * entry's position, never a value.
 */
export function parseRecipientList(value: string): string[] {
  if (value.trim() === "") return [];
  const entries = value.split(",").map((entry) => entry.trim());
  if (entries.length > MAX_BACKUP_RECIPIENTS)
    throw new Error(
      `${BACKUP_RECIPIENTS_ENV} lists ${entries.length} recipients; at most ${MAX_BACKUP_RECIPIENTS} are allowed`,
    );
  entries.forEach((entry, index) => {
    if (!AGE_RECIPIENT_PATTERN.test(entry))
      throw new Error(
        `${BACKUP_RECIPIENTS_ENV} entry ${index + 1} is not an age X25519 public key (age1…)`,
      );
  });
  return entries;
}
