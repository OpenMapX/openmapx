import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defaultDeps } from "../src/commands/backup-restore-instance";
import { ensureComposeImages } from "../src/lib/image-acquisition";
import { repoPaths } from "../src/lib/paths";

vi.mock("../src/lib/image-acquisition", () => ({ ensureComposeImages: vi.fn() }));

let root: string;
let other: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "openmapx-restore-instance-images-"));
  other = mkdtempSync(join(tmpdir(), "openmapx-restore-instance-other-"));
  for (const directory of [root, other]) {
    writeFileSync(join(directory, "pnpm-workspace.yaml"), "packages: []\n");
    mkdirSync(join(directory, "infra", "docker"), { recursive: true });
    mkdirSync(join(directory, "services"));
  }
  // The working directory lies in another instance: the run's own must be used.
  vi.stubEnv("OPENMAPX_ROOT_DIR", undefined);
  vi.spyOn(process, "cwd").mockReturnValue(other);
  vi.mocked(ensureComposeImages).mockReset().mockResolvedValue({ pulled: [] });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
  rmSync(other, { recursive: true, force: true });
});

it.each([
  ["postgis", false],
  ["api postgis", true],
])(
  "makes the images of %s present on the restored instance, with dependencies %s",
  async (ids, withDependencies) => {
    await defaultDeps(root).ensureImages(ids.split(" "), { withDependencies });
    const paths = repoPaths(root);
    expect(paths.infraDir).toBe(join(root, "infra", "docker"));
    expect(vi.mocked(ensureComposeImages).mock.calls).toEqual([
      [ids.split(" "), { withDependencies, paths }],
    ]);
  },
);
