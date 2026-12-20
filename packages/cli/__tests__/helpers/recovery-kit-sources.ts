import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initializeErasureJournal } from "@openmapx/core/erasure-journal";

/** Canonical test keys, as the render writes them: 43 base64url characters, no newline. */
export const RECOVERY_KIT_TEST_KEYS = {
  secretsKey: Buffer.alloc(32, 21).toString("base64url"),
  erasureJournalKey: Buffer.alloc(32, 22).toString("base64url"),
  offlinePackagePrincipalKey: Buffer.alloc(32, 23).toString("base64url"),
};

function writeKey(path: string, value: string): void {
  rmSync(path, { force: true });
  writeFileSync(path, value, { mode: 0o444 });
  chmodSync(path, 0o444);
}

/**
 * What an instance backup's recovery kit reads, as a render leaves it:
 * `.env`, the three keys and the erasure journal bound to its key. Keys
 * already given keep their value; a journal already present is kept.
 */
export function writeRecoveryKitSources(
  infraDir: string,
  keys: Partial<typeof RECOVERY_KIT_TEST_KEYS> = {},
): typeof RECOVERY_KIT_TEST_KEYS {
  const values = { ...RECOVERY_KIT_TEST_KEYS, ...keys };
  mkdirSync(join(infraDir, "secrets"), { recursive: true, mode: 0o700 });
  if (!existsSync(join(infraDir, ".env"))) {
    writeFileSync(join(infraDir, ".env"), "DOMAIN=backup.example.test\n", { mode: 0o600 });
  }
  writeKey(join(infraDir, "secrets", "secrets-key"), values.secretsKey);
  writeKey(join(infraDir, "secrets", "erasure-journal-key"), values.erasureJournalKey);
  writeKey(
    join(infraDir, "secrets", "offline-package-principal-key"),
    values.offlinePackagePrincipalKey,
  );
  const erasure = join(infraDir, "state", "api", "erasure");
  mkdirSync(join(infraDir, "data"), { recursive: true, mode: 0o755 });
  mkdirSync(erasure, { recursive: true, mode: 0o700 });
  chmodSync(erasure, 0o700);
  const journal = join(erasure, "journal.jsonl");
  if (!existsSync(journal)) {
    initializeErasureJournal(
      journal,
      Buffer.from(values.erasureJournalKey, "base64url"),
      new Date("2000-01-01T00:00:00.000Z"),
    );
  }
  return values;
}
