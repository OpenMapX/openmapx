/**
 * The grammar of backup recipients, free of imports beyond the schema library
 * so that browser and contract bundles can load it.
 *
 * Reading is tolerant: a stored or received list holds any well-formed age
 * public key (`age1…`, lower-case bech32, at most 4,096 characters), at most
 * eight of them, of any kinds. A recipient type a later release adds, or a
 * mix of kinds, therefore never makes the configuration unreadable.
 *
 * Writing is strict to the kinds this release encrypts to, one kind per list:
 * classic X25519 keys (`age1…`, what `age-keygen -pq=false` makes) or
 * post-quantum hybrid ML-KEM-768 + X25519 keys (`age1pq1…`, what plain
 * `age-keygen` makes from age 1.4 on, and `age-keygen -pq` in age 1.3).
 * Stock age refuses to encrypt to both
 * kinds at once. The key bytes themselves are checked by the age
 * implementation on the server only (`backup-encryption.ts`).
 */
import z from "zod/v4";

/** A classic X25519 recipient: bech32 `age` with 32 key bytes. */
export const AGE_X25519_RECIPIENT_PATTERN = /^age1[02-9ac-hj-np-z]{58}$/;
/** A post-quantum hybrid recipient: bech32 `age1pq` with 1,216 key bytes. */
export const AGE_HYBRID_RECIPIENT_PATTERN = /^age1pq1[02-9ac-hj-np-z]{1952}$/;
/**
 * Any well-formed age public key: lower-case bech32 whose human-readable part
 * starts with `age` (`age`, `age1pq`, `age1tag`, …), a `1` separator and at
 * least a checksum's worth of data characters.
 */
export const AGE_RECIPIENT_PATTERN = /^age1(?:[0-9a-z]*1)?[02-9ac-hj-np-z]{6,}$/;
/** The longest recipient a stored or received list may hold. */
export const AGE_RECIPIENT_MAX_LENGTH = 4096;
/** The length of a hybrid recipient, the longest kind this release writes. */
export const AGE_HYBRID_RECIPIENT_LENGTH = 1959;
export const MAX_BACKUP_RECIPIENTS = 8;
export const BACKUP_RECIPIENTS_ENV = "BACKUP_RECIPIENTS";
export const MIXED_RECIPIENTS_MESSAGE =
  "Backup recipients mix post-quantum (age1pq1…) and classic (age1…) keys; age encrypts to one kind at a time, so list keys of one kind only";

export type AgeRecipientKind = "x25519" | "hybrid";

/** A recipient list this release refuses to write or encrypt to; its message holds no value. */
export class BackupRecipientsRefusal extends Error {
  override name = "BackupRecipientsRefusal";
}

/** Whether the value is a well-formed age public key of any kind. */
export function isWellFormedRecipient(value: string): boolean {
  return value.length <= AGE_RECIPIENT_MAX_LENGTH && AGE_RECIPIENT_PATTERN.test(value);
}

/** The kind this release writes that the value spells, by its form alone, or null. */
export function knownRecipientKind(value: string): AgeRecipientKind | null {
  if (AGE_X25519_RECIPIENT_PATTERN.test(value)) return "x25519";
  if (AGE_HYBRID_RECIPIENT_PATTERN.test(value)) return "hybrid";
  return null;
}

/** The bech32 human-readable part, which names the recipient's type. */
const recipientPrefix = (value: string) => value.slice(0, value.lastIndexOf("1"));

/** Whether the list holds recipients of more than one type, told apart by prefix. */
export function mixesRecipientKinds(recipients: readonly string[]): boolean {
  return new Set(recipients.map(recipientPrefix)).size > 1;
}

/** The list as stored or received: tolerant of recipient types and of a mix. */
export const backupRecipientsSchema = z
  .array(z.string().max(AGE_RECIPIENT_MAX_LENGTH).regex(AGE_RECIPIENT_PATTERN))
  .max(MAX_BACKUP_RECIPIENTS);

/**
 * Refuses a list this release cannot write: more than eight entries, an
 * entry that is not an X25519 or hybrid key by its form, or a mix of the
 * two. The message names `subject` and the entry's position, never a value.
 */
export function assertWritableRecipients(recipients: readonly string[], subject: string): void {
  if (recipients.length > MAX_BACKUP_RECIPIENTS)
    throw new BackupRecipientsRefusal(
      `${subject} lists ${recipients.length} recipients; at most ${MAX_BACKUP_RECIPIENTS} are allowed`,
    );
  recipients.forEach((recipient, index) => {
    if (knownRecipientKind(recipient) === null)
      throw new BackupRecipientsRefusal(
        `${subject} entry ${index + 1} is not a recipient this release can encrypt to; use age1… (X25519) or age1pq1… (post-quantum hybrid) keys`,
      );
  });
  if (mixesRecipientKinds(recipients))
    throw new BackupRecipientsRefusal(`${subject}: ${MIXED_RECIPIENTS_MESSAGE}`);
}

/** Whether `assertWritableRecipients` accepts the list. */
export function isWritableRecipientList(recipients: readonly string[]): boolean {
  try {
    assertWritableRecipients(recipients, "Backup recipients");
    return true;
  } catch {
    return false;
  }
}

/**
 * Why nothing can be encrypted to the host list, ending with what did not
 * happen (`outcome`, such as "nothing was copied"); null when the list is
 * writable. The message names the cause and never a key.
 */
export function unusableRecipientsMessage(
  recipients: readonly string[],
  outcome: string,
): string | null {
  if (!recipients.length) return `No backup recipients are configured, so ${outcome}.`;
  if (isWritableRecipientList(recipients)) return null;
  const cause = recipients.some((recipient) => knownRecipientKind(recipient) === null)
    ? "include a key of a kind this release cannot encrypt to"
    : "mix post-quantum (age1pq1…) and classic (age1…) keys, and age encrypts to one kind at a time";
  return `Backup recipients ${cause}; ${outcome}. List age1… or age1pq1… keys of one kind`;
}

/**
 * The comma-separated host variable as a list, read tolerantly: entries
 * trimmed, an empty or blank value meaning none. Refuses only a malformed
 * list: an entry that is not a well-formed age public key, an empty entry and
 * more than eight entries. The message names the variable and the entry's
 * position, never a value.
 */
export function parseRecipientList(value: string): string[] {
  if (value.trim() === "") return [];
  const entries = value.split(",").map((entry) => entry.trim());
  if (entries.length > MAX_BACKUP_RECIPIENTS)
    throw new Error(
      `${BACKUP_RECIPIENTS_ENV} lists ${entries.length} recipients; at most ${MAX_BACKUP_RECIPIENTS} are allowed`,
    );
  entries.forEach((entry, index) => {
    if (!isWellFormedRecipient(entry))
      throw new Error(
        `${BACKUP_RECIPIENTS_ENV} entry ${index + 1} is not an age public key (age1…)`,
      );
  });
  return entries;
}
