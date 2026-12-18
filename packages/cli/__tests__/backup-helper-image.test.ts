import { services } from "@openmapx/core/server";
import { execa } from "execa";
import { afterEach, expect, it, vi } from "vitest";
import { resolveBackupHelperImage } from "../src/lib/backup-helper-image";

vi.mock("execa", () => ({ execa: vi.fn() }));
const ref = `ghcr.io/openmapx/cli@sha256:${"a".repeat(64)}`;
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
it("prefers the digest pinned by the launcher", async () => {
  vi.stubEnv("OPENMAPX_LAUNCHER_IMAGE", ref);
  await expect(resolveBackupHelperImage("/missing")).resolves.toBe(ref);
});
it("uses the generation pin and refuses mutable images", async () => {
  vi.stubEnv("OPENMAPX_LAUNCHER_IMAGE", "cli:latest");
  vi.spyOn(services, "currentConfigurationGeneration").mockReturnValue("current");
  vi.spyOn(services, "readGenerationCliImage").mockReturnValueOnce(ref).mockReturnValue("local");
  await expect(resolveBackupHelperImage("/instance")).resolves.toBe(ref);
  const id = "sha256:" + "f".repeat(64);
  vi.mocked(execa)
    .mockResolvedValueOnce({ exitCode: 0, stdout: id } as never)
    .mockResolvedValueOnce({ exitCode: 0, stdout: "mutable:tag" } as never);
  await expect(resolveBackupHelperImage("/instance")).resolves.toBe(id);
  expect(execa).toHaveBeenCalledWith(
    "docker",
    ["image", "inspect", "--format", "{{.Id}}", "openmapx-cli:local"],
    expect.objectContaining({ reject: false }),
  );
  await expect(resolveBackupHelperImage("/instance")).rejects.toThrow("Build the backup helper");
});
