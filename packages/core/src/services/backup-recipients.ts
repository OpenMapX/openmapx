/**
 * The grammar of backup recipients: age v1 native public keys of one kind per
 * list, at most eight. Either classic X25519 keys (`age1…`, what
 * `age-keygen -pq=false` makes) or post-quantum hybrid ML-KEM-768 + X25519
 * keys (`age1pq1…`, what plain `age-keygen` makes from age 1.3 on). Stock age
 * refuses to encrypt to both kinds at once, and so does this grammar. Each key
 * is decoded by the age implementation itself, so its checksum and length are
 * checked, not only its alphabet. Tag and plugin recipients are refused.
 */
import { Encrypter } from "age-encryption";
import z from "zod/v4";

/** A classic X25519 recipient: bech32 `age` with 32 key bytes. */
export const AGE_X25519_RECIPIENT_PATTERN = /^age1[02-9ac-hj-np-z]{58}$/;
/** A post-quantum hybrid recipient: bech32 `age1pq` with 1,216 key bytes. */
export const AGE_HYBRID_RECIPIENT_PATTERN = /^age1pq1[02-9ac-hj-np-z]{1952}$/;
/** Either kind; what a schema can say without decoding the key. */
export const AGE_RECIPIENT_PATTERN = /^age1(?:[02-9ac-hj-np-z]{58}|pq1[02-9ac-hj-np-z]{1952})$/;
/** The longest recipient, a hybrid one. */
export const AGE_RECIPIENT_MAX_LENGTH = 1959;
export const MAX_BACKUP_RECIPIENTS = 8;
export const BACKUP_RECIPIENTS_ENV = "BACKUP_RECIPIENTS";
export const MIXED_RECIPIENTS_MESSAGE =
  "Backup recipients mix post-quantum (age1pq1…) and classic (age1…) keys; age encrypts to one kind at a time, so list keys of one kind only";

export type AgeRecipientKind = "x25519" | "hybrid";

/**
 * The kind of a recipient the age implementation accepts, or null for a
 * string outside the grammar, with a bad checksum or of another type.
 */
export function ageRecipientKind(value: string): AgeRecipientKind | null {
  const kind = AGE_X25519_RECIPIENT_PATTERN.test(value)
    ? "x25519"
    : AGE_HYBRID_RECIPIENT_PATTERN.test(value)
      ? "hybrid"
      : null;
  if (kind === null) return null;
  try {
    // Decodes the key now; encryption happens only on `encrypt`.
    new Encrypter().addRecipient(value);
    return kind;
  } catch {
    return null;
  }
}

/** Whether the list mixes the two kinds. Entries outside the grammar count as neither. */
export function mixesRecipientKinds(recipients: readonly string[]): boolean {
  const kinds = new Set(recipients.map(ageRecipientKind).filter((kind) => kind !== null));
  return kinds.size > 1;
}

/** The list as the platform configuration and the agent's results carry it. */
export const backupRecipientsSchema = z
  .array(
    z
      .string()
      .max(AGE_RECIPIENT_MAX_LENGTH)
      .regex(AGE_RECIPIENT_PATTERN)
      .refine((value) => ageRecipientKind(value) !== null, "Not a valid age public key"),
  )
  .max(MAX_BACKUP_RECIPIENTS)
  .refine((recipients) => !mixesRecipientKinds(recipients), MIXED_RECIPIENTS_MESSAGE);

/**
 * The comma-separated host variable as a list: entries trimmed, an empty or
 * blank value meaning none. Refuses an entry the age implementation does not
 * accept as an X25519 or hybrid key, an empty entry, more than eight entries
 * and a list that mixes the two kinds. The message names the variable and the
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
    if (ageRecipientKind(entry) === null)
      throw new Error(
        `${BACKUP_RECIPIENTS_ENV} entry ${index + 1} is not an age public key (age1… or age1pq1…)`,
      );
  });
  if (mixesRecipientKinds(entries))
    throw new Error(`${BACKUP_RECIPIENTS_ENV}: ${MIXED_RECIPIENTS_MESSAGE}`);
  return entries;
}
