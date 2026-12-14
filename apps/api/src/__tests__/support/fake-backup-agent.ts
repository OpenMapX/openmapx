import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, vi } from "vitest";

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

/** Exercise the real stream opener with an in-memory operation result and byte transport. */
export function installBackupAgent(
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
  let directory: string;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), "backup-agent-"));
    writeFileSync(join(directory, "token"), "test-token", { mode: 0o600 });
    vi.stubEnv("OPS_AGENT_URL", "https://agent.invalid");
    vi.stubEnv("OPS_AGENT_TOKEN_FILE", join(directory, "token"));
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  });
  let read: Awaited<ReturnType<typeof open>>["read"];
  vi.doMock("../../services/ops-client", async (original) => ({
    ...(await original<typeof import("../../services/ops-client")>()),
    createApiOpsClient: () => ({}),
    executeAndWait: async (
      _client: unknown,
      operation: { backupId: string },
      _key: string,
      options: { signal: AbortSignal },
    ) => {
      const result = await open(operation.backupId, options.signal);
      read = result.read;
      return { ...result, streamId: "test-stream", capability: "test-capability" };
    },
  }));
  vi.doMock("@openmapx/core/ops", async (original) => ({
    ...(await original<typeof import("@openmapx/core/ops")>()),
    withBackupStream: ({ signal }: { signal: AbortSignal }, use: Parameters<typeof read>[0]) =>
      read(use, signal),
  }));
}
