import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { vi } from "vitest";

export const BACKUP_RECIPIENT = "age15qyctna69jk6y9xrxrrmnztlrrheq967m2r0je5vjchgmn5kzdhq4yx5vz";

const fixtureDir = fileURLToPath(
  new URL(
    "../../../../../packages/core/src/services/__tests__/fixtures/portable/",
    import.meta.url,
  ),
);
export const manifestBytes = readFileSync(`${fixtureDir}fixture-backup/manifest.json`);
// Ciphertext: whatever the API made of these bytes, it could not read a manifest from them.
export const encryptedBytes = Buffer.from(
  readFileSync(`${fixtureDir}fixture-backup.omxbackup.age.b64`, "utf8").replace(/\s+/g, ""),
  "base64",
);

/** Supply an encrypted stream and descriptor to the download and copy handlers. */
export function installBackupStream(
  open: (
    name: string,
    signal: AbortSignal,
  ) => Promise<{
    read: (
      use: (body: ReadableStream<Uint8Array>) => Promise<unknown>,
      signal: AbortSignal,
    ) => Promise<unknown>;
  }>,
) {
  vi.doMock("../../services/backup-streams", () => ({ openBackupStream: open }));
}
