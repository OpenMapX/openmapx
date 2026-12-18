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
    const snapshot = vi.fn();
    vi.doMock("../admin-ops", () => ({ INFRA_DIR: infra, hostStatus: snapshot }));
    const { readReleaseStatus } = await import("../release-status");
    const update = fixture("update.json");
    const dir = services.releaseUpdateDirectory(infra, update.updateId);
    services.writeReleaseRecordAtomically(join(dir, "update.json"), update);
    services.writeReleaseRecordAtomically(join(dir, "attempt-1.json"), {
      ...fixture("attempt-apply.json"),
      launchedBy: "host-cli",
    });
    await expect(readReleaseStatus()).resolves.toMatchObject({
      open: true,
      hostAttempt: "unverified",
      update: { updateId: update.updateId },
    });
    const attempt = {
      updateId: update.updateId,
      attemptId: fixture("attempt-apply.json").attemptId,
      state: "running",
    };
    snapshot.mockReturnValue({ release: { attempt } });
    expect(await readReleaseStatus()).toMatchObject({ open: true, hostAttempt: "running" });
    snapshot.mockReturnValue({ release: { attempt: { ...attempt, attemptId: update.updateId } } });
    expect(await readReleaseStatus()).toMatchObject({ open: true, hostAttempt: "unverified" });
    snapshot.mockReturnValue({ release: { attempt: { ...attempt, state: null } } });
    expect(await readReleaseStatus()).not.toHaveProperty("hostAttempt");
    services.writeReleaseRecordAtomically(
      join(dir, "progress.json"),
      fixture("progress-committed.json"),
    );
    const hold = {
      serviceId: "postgis",
      imageMajor: 19,
      foundMajors: [18],
      heldImage: `ghcr.io/baosystems/postgis:18-3.6@sha256:${"d".repeat(64)}`,
    };
    snapshot.mockReturnValue({ release: { engineHolds: [hold] } });
    await expect(readReleaseStatus()).resolves.toMatchObject({
      open: false,
      progress: { outcome: "committed" },
      engineHolds: [hold],
    });
    writeFileSync(join(dir, "progress.json"), "{");
    await expect(readReleaseStatus()).resolves.toMatchObject({
      unavailable: true,
      unreadable: true,
    });
  } finally {
    vi.doUnmock("../admin-ops");
    vi.unstubAllEnvs();
    rmSync(infra, { recursive: true, force: true });
  }
});
