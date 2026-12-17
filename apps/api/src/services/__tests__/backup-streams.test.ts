import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HOST_STATUS_FILE, HOST_STATUS_MAX_AGE_MS } from "@openmapx/core/build-artifacts";
import { expect, it, vi } from "vitest";

it("opens only local backup directories and exports a single age stream with fresh host keys", async () => {
  const root = mkdtempSync(join(tmpdir(), "openmapx-export-"));
  const infra = join(root, "infra", "docker");
  const fixture = resolve(
    import.meta.dirname,
    "../../../../../packages/core/src/services/__tests__/fixtures/portable/fixture-backup",
  );
  const { name } = JSON.parse(readFileSync(join(fixture, "manifest.json"), "utf8"));
  const dir = join(infra, "backups", name);
  const recipient = "age15qyctna69jk6y9xrxrrmnztlrrheq967m2r0je5vjchgmn5kzdhq4yx5vz";
  try {
    vi.stubEnv("DOCKER_INFRA_DIR", infra);
    const { openBackupStream } = await import("../backup-streams");
    const signal = new AbortController().signal;
    cpSync(fixture, dir, { recursive: true });
    mkdirSync(join(infra, "state", "host-status"), { recursive: true });
    const publish = (at: number) =>
      writeFileSync(
        join(infra, HOST_STATUS_FILE),
        JSON.stringify({
          at,
          services: null,
          storage: null,
          system: null,
          sources: null,
          release: {},
          postgres: null,
          backup: {
            recipients: [recipient],
            keys: null,
            verifying: false,
            retentionDays: 30,
            instanceId: null,
          },
        }),
        { mode: 0o600 },
      );
    publish(Date.now() - HOST_STATUS_MAX_AGE_MS);
    await expect(openBackupStream(name, signal)).rejects.toThrow("BACKUP_RECIPIENTS");
    publish(Date.now());
    const stream = await openBackupStream(name, signal);
    const content = await stream.read(
      async (body) => Buffer.from(await new Response(body).arrayBuffer()),
      signal,
    );
    expect(content.length).toBe(stream.contentLength);
    expect(content.toString("utf8", 0, 21)).toMatch(/^age-encryption.org\/v1/);
    await expect(stream.read(async () => {}, signal)).rejects.toThrow("already read");
    rmSync(dir, { recursive: true });
    symlinkSync(fixture, dir);
    await expect(openBackupStream(name, signal)).rejects.toThrow("Invalid backup directory");
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
