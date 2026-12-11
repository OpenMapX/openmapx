import type { services } from "@openmapx/core/server";
import { execa } from "execa";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { selectedReleaseServiceFiles } from "../src/lib/release-service-files";

vi.mock("execa", () => ({ execa: vi.fn() }));

const IMAGE = `ghcr.io/openmapx/ops-agent@sha256:${"a".repeat(64)}`;
const release = {
  release: "synthetic",
  images: { "ops-agent": IMAGE },
} as unknown as services.ReleaseManifest;
const calls = () => vi.mocked(execa).mock.calls.map(([, args]) => [...(args as string[])]);

let present: boolean;
beforeEach(() => {
  present = true;
  vi.stubEnv("OPENMAPX_RELEASE", "stable");
  vi.mocked(execa)
    .mockReset()
    .mockImplementation((async (_file: string, args: string[]) => {
      if (args[0] === "image" && args[1] === "inspect" && args.length === 3)
        return present
          ? { exitCode: 0, stdout: "[]", stderr: "" }
          : { exitCode: 1, stdout: "", stderr: `Error: No such image: ${IMAGE}` };
      if (args[0] === "image" && args[1] === "pull")
        return { exitCode: 1, stdout: "", stderr: "denied: requested access is denied" };
      if (args[0] === "run") return { exitCode: 1, stdout: "", stderr: "not a release image" };
      return { exitCode: 0, stdout: "", stderr: "" };
    }) as never);
});
afterEach(() => vi.unstubAllEnvs());

it("makes the release's image present, then reads it without pulling", async () => {
  await expect(selectedReleaseServiceFiles(release)).rejects.toThrow("not a release image");
  expect(calls()).toEqual([
    ["image", "inspect", IMAGE],
    [
      "run",
      "--pull=never",
      "--rm",
      "--network",
      "none",
      "--read-only",
      IMAGE,
      "node",
      "dist/cli.mjs",
      "compose",
      "release-files",
    ],
  ]);
});

it("runs nothing when the release's image cannot be pulled", async () => {
  present = false;
  await expect(selectedReleaseServiceFiles(release)).rejects.toThrow(
    `The image ${IMAGE} could not be pulled: denied: requested access is denied`,
  );
  expect(calls()).toEqual([
    ["image", "inspect", IMAGE],
    ["image", "pull", IMAGE],
  ]);
});
