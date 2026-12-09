/**
 * age v1 encryption of a portable backup to X25519 public keys. The instance
 * only encrypts; the identity that decrypts is read for the duration of one
 * command and never stored. No passphrase path exists: a passphrase-encrypted
 * file is refused.
 */
import { Decrypter, Encrypter, type Identity, type Stanza } from "age-encryption";
import { AGE_RECIPIENT_PATTERN, MAX_BACKUP_RECIPIENTS } from "./backup-recipients";

export {
  AGE_RECIPIENT_PATTERN,
  BACKUP_RECIPIENTS_ENV,
  MAX_BACKUP_RECIPIENTS,
  parseRecipientList,
} from "./backup-recipients";

/** A stream that reports its own length for a plaintext of `plainLength` bytes, header included. */
export type SizedStream = ReadableStream<Uint8Array> & { size(plainLength: number): number };

export const PASSPHRASE_ENCRYPTED_MESSAGE =
  "This file is encrypted with a passphrase; OpenMapX backups use age public keys";
const AGE_HEADER = new TextEncoder().encode("age-encryption.org/v1\n");

/**
 * Encrypts the stream to every recipient. A recipient outside the X25519
 * grammar is refused before anything is read: a release that cannot encrypt
 * to a configured recipient refuses, never falls back to plaintext.
 */
export async function encryptStream(
  plain: ReadableStream<Uint8Array>,
  recipients: readonly string[],
): Promise<SizedStream> {
  if (recipients.length === 0) throw new Error("Encryption needs at least one recipient");
  if (recipients.length > MAX_BACKUP_RECIPIENTS)
    throw new Error(`Encryption takes at most ${MAX_BACKUP_RECIPIENTS} recipients`);
  const encrypter = new Encrypter();
  recipients.forEach((recipient, index) => {
    if (!AGE_RECIPIENT_PATTERN.test(recipient))
      throw new Error(`Recipient ${index + 1} is not an age X25519 public key (age1…)`);
    encrypter.addRecipient(recipient);
  });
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
 * Decrypts with every `AGE-SECRET-KEY-1…` line of an age identity file;
 * comments and blank lines are ignored. The header is checked before the
 * promise resolves; a truncated or changed payload fails the returned stream.
 */
export async function decryptStream(
  cipher: ReadableStream<Uint8Array>,
  identityFileText: string,
): Promise<ReadableStream<Uint8Array>> {
  const keys = identityFileText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("AGE-SECRET-KEY-1"));
  if (keys.length === 0)
    throw new Error("The identity file holds no age secret key (AGE-SECRET-KEY-1…)");
  const decrypter = new Decrypter();
  decrypter.addIdentity(passphraseRefusal);
  for (const key of keys) decrypter.addIdentity(key);
  return decrypter.decrypt(cipher);
}
