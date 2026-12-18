import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readHostStatus } from "@openmapx/core/build-artifacts";
import { repoPaths } from "@openmapx/core/server";

export type { HardlinkApplySummary } from "@openmapx/core/ops";

// Path resolution for an API running on the host (`pnpm dev`), which can read
// the deployment directly. The API container has no host checkout: its
// `/app/infra/docker` holds no configuration, and the deployment reaches it
// through the environment and read-only mounts.
//
// Order of preference:
//   1. `DOCKER_INFRA_DIR` — explicit override.
//   2. `repoPaths()` — `OPENMAPX_ROOT_DIR` or the checkout found by walking up.
//   3. Walk up from this file's location.

function findInfraDir(): string {
  if (process.env.DOCKER_INFRA_DIR) return process.env.DOCKER_INFRA_DIR;
  try {
    return repoPaths().infraDir;
  } catch {
    // `findRepoRoot()` couldn't see a workspace marker (bundled prod build
    // without OPENMAPX_ROOT_DIR set, or running outside the repo tree).
    // Fall back to the relative-walk heuristic.
    const thisFile = fileURLToPath(import.meta.url);
    return join(dirname(thisFile), "..", "..", "..", "..", "infra", "docker");
  }
}

export const INFRA_DIR = findInfraDir();

export function hostStatus() {
  return readHostStatus(INFRA_DIR);
}
export async function isDockerAvailable() {
  return !!hostStatus()?.services;
}
