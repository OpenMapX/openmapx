import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const ALGORITHM = "aes-256-gcm" as const;
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** A stored secret does not open with the configured secrets key. */
export class SecretDecryptionError extends Error {
  constructor() {
    super(
      "A stored secret cannot be decrypted with the configured secrets key: the key differs " +
        "from the one the secret was saved with, or the stored value is damaged",
    );
    this.name = "SecretDecryptionError";
  }
}

/**
 * The version of the secrets key that `encrypt` uses. Every sealed value
 * records the version it was written with, so a later key can be introduced
 * beside this one and rows told apart during a rotation.
 */
export const SECRETS_KEY_VERSION = 1 as const;

/** One value sealed with the secrets key, as it is stored. */
export interface SealedSecret {
  ciphertext: string;
  iv: string;
  tag: string;
  keyVersion: number;
}

export const extensionSettingAad = (extensionId: string, key: string) =>
  `extension_setting:${extensionId}:${key}`;
export function sealSecret(
  key: Buffer,
  plaintext: string,
  aad: string,
): SealedSecret & { keyVersion: typeof SECRETS_KEY_VERSION } {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    ciphertext: encrypted.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    keyVersion: SECRETS_KEY_VERSION,
  };
}

/** Opens a sealed value for the row named by `aad`. Refuses an unknown key version. */
export function openSecret(key: Buffer, sealed: SealedSecret, aad: string): string {
  if (sealed.keyVersion !== SECRETS_KEY_VERSION) throw new SecretDecryptionError();

  const ivBytes = Buffer.from(sealed.iv, "base64");
  const tagBytes = Buffer.from(sealed.tag, "base64");
  // A shortened tag would weaken authentication; only the lengths encrypt() writes open.
  if (ivBytes.length !== IV_BYTES || tagBytes.length !== TAG_BYTES) {
    throw new SecretDecryptionError();
  }
  try {
    const decipher = createDecipheriv(ALGORITHM, key, ivBytes, { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(tagBytes);
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(sealed.ciphertext, "base64")),
      decipher.final(),
    ]);
    return decrypted.toString("utf8");
  } catch {
    throw new SecretDecryptionError();
  }
}
