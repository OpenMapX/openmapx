import { expect, it, vi } from "vitest";
import { restoreExtensionRoleHelper } from "../src/commands/backup-restore-instance";

const docker = vi.hoisted(() => vi.fn());
vi.mock("execa", () => ({ execa: docker }));

it("passes the verifier to the restore process on stdin and preserves its failure diagnostic", async () => {
  docker.mockResolvedValueOnce({ exitCode: 2, stderr: " helper refused the request\n" });
  await expect(
    restoreExtensionRoleHelper().run(["provision", "demo_writer"], {
      stdin: "verifier\n",
      timeoutMs: 12000,
    }),
  ).rejects.toThrow("The database role helper failed (exit 2): helper refused the request");
  expect(docker).toHaveBeenCalledWith(
    "docker",
    [
      "exec",
      "-i",
      "openmapx-postgis",
      "/usr/local/bin/openmapx-extension-roles",
      "provision",
      "demo_writer",
    ],
    { input: "verifier\n", timeout: 12000, maxBuffer: 64 * 1024, reject: false },
  );
});
