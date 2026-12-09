/**
 * age v1 encryption of a portable backup to public keys of one kind: classic
 * X25519 or post-quantum hybrid. The instance only encrypts; the identity
 * that decrypts is read for the duration of one command and never stored. No
 * passphrase path exists: a passphrase-encrypted file is refused.
 */
import { Decrypter, Encrypter, type Identity, type Stanza } from "age-encryption";
import {
  ageRecipientKind,
  MAX_BACKUP_RECIPIENTS,
  MIXED_RECIPIENTS_MESSAGE,
  mixesRecipientKinds,
} from "./backup-recipients";

export {
  AGE_HYBRID_RECIPIENT_PATTERN,
  AGE_RECIPIENT_MAX_LENGTH,
  AGE_RECIPIENT_PATTERN,
  AGE_X25519_RECIPIENT_PATTERN,
  type AgeRecipientKind,
  ageRecipientKind,
  BACKUP_RECIPIENTS_ENV,
  backupRecipientsSchema,
  MAX_BACKUP_RECIPIENTS,
  MIXED_RECIPIENTS_MESSAGE,
  mixesRecipientKinds,
  parseRecipientList,
} from "./backup-recipients";

/** A stream that reports its own length for a plaintext of `plainLength` bytes, header included. */
export type SizedStream = ReadableStream<Uint8Array> & { size(plainLength: number): number };

export const PASSPHRASE_ENCRYPTED_MESSAGE =
  "This file is encrypted with a passphrase; OpenMapX backups use age public keys";
const AGE_HEADER = new TextEncoder().encode("age-encryption.org/v1\n");

/**
 * Encrypts the stream to every recipient. A recipient outside the grammar or
 * a list that mixes the two kinds is refused before anything is read: a
 * release that cannot encrypt to a configured recipient refuses, never falls
 * back to plaintext.
 */
export async function encryptStream(
  plain: ReadableStream<Uint8Array>,
  recipients: readonly string[],
): Promise<SizedStream> {
  if (recipients.length === 0) throw new Error("Encryption needs at least one recipient");
  if (recipients.length > MAX_BACKUP_RECIPIENTS)
    throw new Error(`Encryption takes at most ${MAX_BACKUP_RECIPIENTS} recipients`);
  recipients.forEach((recipient, index) => {
    if (ageRecipientKind(recipient) === null)
      throw new Error(`Recipient ${index + 1} is not an age public key (age1… or age1pq1…)`);
  });
  if (mixesRecipientKinds(recipients)) throw new Error(MIXED_RECIPIENTS_MESSAGE);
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
 * truncated or changed payload fails the returned stream.
 */
export async function decryptStream(
  cipher: ReadableStream<Uint8Array>,
  identityFileText: string,
): Promise<ReadableStream<Uint8Array>> {
  const keys = identityFileText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) => line.startsWith("AGE-SECRET-KEY-1") || line.startsWith("AGE-SECRET-KEY-PQ-1"),
    );
  if (keys.length === 0)
    throw new Error(
      "The identity file holds no age secret key (AGE-SECRET-KEY-1… or AGE-SECRET-KEY-PQ-1…)",
    );
  const decrypter = new Decrypter();
  decrypter.addIdentity(passphraseRefusal);
  for (const key of keys) decrypter.addIdentity(key);
  return decrypter.decrypt(cipher);
}
