import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { services } from "@openmapx/core/server";
import { expect, it, vi } from "vitest";

it("reads the live update fence even without timer status and refuses unreadable progress", async () => {
  const infra = mkdtempSync(join(tmpdir(), "openmapx-release-status-"));
  const fixture = (file: string) =>
    JSON.parse(
      readFileSync(
        join(
          import.meta.dirname,
          "../../../../../packages/core/src/ops/__fixtures__/release-helper-v1",
          file,
        ),
        "utf8",
      ),
    );
  try {
    vi.stubEnv("DOCKER_INFRA_DIR", infra);
    const { readReleaseStatus } = await import("../release-status");
    const update = fixture("update.json");
    const dir = services.releaseUpdateDirectory(infra, update.updateId);
    services.writeReleaseRecordAtomically(join(dir, "update.json"), update);
    services.writeReleaseRecordAtomically(
      join(dir, "attempt-1.json"),
      fixture("attempt-apply.json"),
    );
    await expect(readReleaseStatus()).resolves.toMatchObject({
      open: true,
      update: { updateId: update.updateId },
    });
    services.writeReleaseRecordAtomically(
      join(dir, "progress.json"),
      fixture("progress-committed.json"),
    );
    await expect(readReleaseStatus()).resolves.toMatchObject({
      open: false,
      progress: { outcome: "committed" },
    });
    writeFileSync(join(dir, "progress.json"), "{");
    await expect(readReleaseStatus()).resolves.toMatchObject({
      unavailable: true,
      unreadable: true,
    });
  } finally {
    vi.unstubAllEnvs();
    rmSync(infra, { recursive: true, force: true });
  }
});
