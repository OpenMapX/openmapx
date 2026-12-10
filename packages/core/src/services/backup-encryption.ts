/**
 * age v1 encryption of a portable backup to public keys of one kind: classic
 * X25519 or post-quantum hybrid. The instance only encrypts; the identity
 * that decrypts is read for the duration of one command and never stored. No
 * passphrase path exists: a passphrase-encrypted file is refused.
 */
import { Decrypter, Encrypter, type Identity, type Stanza } from "age-encryption";
import {
  type AgeRecipientKind,
  assertWritableRecipients,
  BackupRecipientsRefusal,
  knownRecipientKind,
} from "./backup-recipients";

export {
  AGE_HYBRID_RECIPIENT_LENGTH,
  AGE_HYBRID_RECIPIENT_PATTERN,
  AGE_RECIPIENT_MAX_LENGTH,
  AGE_RECIPIENT_PATTERN,
  AGE_X25519_RECIPIENT_PATTERN,
  type AgeRecipientKind,
  assertWritableRecipients,
  BACKUP_RECIPIENTS_ENV,
  BackupRecipientsRefusal,
  backupRecipientsSchema,
  isWellFormedRecipient,
  isWritableRecipientList,
  knownRecipientKind,
  MAX_BACKUP_RECIPIENTS,
  MIXED_RECIPIENTS_MESSAGE,
  mixesRecipientKinds,
  parseRecipientList,
  unusableRecipientsMessage,
} from "./backup-recipients";

/**
 * The kind of a recipient this release encrypts to, decoded by the age
 * implementation, so its checksum and key length are checked; null for any
 * other value, including a well-formed key of another type.
 */
export function ageRecipientKind(value: string): AgeRecipientKind | null {
  const kind = knownRecipientKind(value);
  if (kind === null) return null;
  try {
    // Decodes the key now; encryption happens only on `encrypt`.
    new Encrypter().addRecipient(value);
    return kind;
  } catch {
    return null;
  }
}

/**
 * Refuses a list this release cannot encrypt to: everything
 * `assertWritableRecipients` refuses, plus a key the age implementation does
 * not decode. The message names `subject` and the problem, never a value.
 */
export function assertEncryptableRecipients(
  recipients: readonly string[],
  subject = "Backup recipients",
): void {
  assertWritableRecipients(recipients, subject);
  recipients.forEach((recipient, index) => {
    if (ageRecipientKind(recipient) === null)
      throw new BackupRecipientsRefusal(
        `${subject} entry ${index + 1} is not a valid age public key`,
      );
  });
}

/**
 * The render's check of the operator's own list: a key of a kind this release
 * knows must decode, and a list of known kinds only must not mix them. A
 * well-formed key of another kind passes, alone or mixed, so a newer
 * release's key left in `.env` never blocks a render; `encryptStream`
 * refuses it when a copy is made.
 */
export function assertRenderableRecipients(recipients: readonly string[], subject: string): void {
  recipients.forEach((recipient, index) => {
    if (knownRecipientKind(recipient) !== null && ageRecipientKind(recipient) === null)
      throw new BackupRecipientsRefusal(
        `${subject} entry ${index + 1} is not a valid age public key`,
      );
  });
  if (recipients.every((recipient) => knownRecipientKind(recipient) !== null))
    assertWritableRecipients(recipients, subject);
}

/** A stream that reports its own length for a plaintext of `plainLength` bytes, header included. */
export type SizedStream = ReadableStream<Uint8Array> & { size(plainLength: number): number };

export const PASSPHRASE_ENCRYPTED_MESSAGE =
  "This file is encrypted with a passphrase; OpenMapX backups use age public keys";
const AGE_HEADER = new TextEncoder().encode("age-encryption.org/v1\n");

/**
 * Encrypts the stream to every recipient. A recipient of a type this release
 * does not know, an invalid key or a list that mixes kinds is refused before
 * anything is read: a release that cannot encrypt to a configured recipient
 * refuses the copy, never falls back to plaintext.
 */
export async function encryptStream(
  plain: ReadableStream<Uint8Array>,
  recipients: readonly string[],
): Promise<SizedStream> {
  if (recipients.length === 0) throw new Error("Encryption needs at least one recipient");
  assertEncryptableRecipients(recipients);
  const encrypter = new Encrypter();
  for (const recipient of recipients) encrypter.addRecipient(recipient);
  return encrypter.encrypt(plain);
}

/** Whether the bytes start with the age v1 header line. */
export function isAgeEncrypted(head: Uint8Array): boolean {
  return (
    head.length >= AGE_HEADER.length && AGE_HEADER.every((byte, index) => head[index] === byte)
  );
}

/** Refuses a header whose only stanzas are scrypt ones, before any identity is tried. */
const passphraseRefusal: Identity = {
  unwrapFileKey(stanzas: Stanza[]) {
    if (stanzas.length > 0 && stanzas.every((stanza) => stanza.args[0] === "scrypt"))
      throw new Error(PASSPHRASE_ENCRYPTED_MESSAGE);
    return null;
  },
};

/**
 * Decrypts with every `AGE-SECRET-KEY-1…` (X25519) and `AGE-SECRET-KEY-PQ-1…`
 * (hybrid) line of an age identity file; comments, blank lines and other
 * lines are ignored. The header is checked before the promise resolves; a
 * truncated or changed payload fails the returned stream. A malformed key is
 * refused by its line number: the age implementation's own message repeats
 * the key, and a secret must never reach a terminal or a log.
 */
export async function decryptStream(
  cipher: ReadableStream<Uint8Array>,
  identityFileText: string,
): Promise<ReadableStream<Uint8Array>> {
  const keys = identityFileText
    .split(/\r?\n/)
    .map((line, index) => ({ key: line.trim(), line: index + 1 }))
    .filter(
      ({ key }) => key.startsWith("AGE-SECRET-KEY-1") || key.startsWith("AGE-SECRET-KEY-PQ-1"),
    );
  if (keys.length === 0)
    throw new Error(
      "The identity file holds no age secret key (AGE-SECRET-KEY-1… or AGE-SECRET-KEY-PQ-1…)",
    );
  const decrypter = new Decrypter();
  decrypter.addIdentity(passphraseRefusal);
  for (const { key, line } of keys) {
    try {
      decrypter.addIdentity(key);
    } catch {
      throw new Error(`Line ${line} of the identity file is not a valid age secret key`);
    }
  }
  return decrypter.decrypt(cipher);
}
