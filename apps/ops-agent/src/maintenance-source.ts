import { RELEASE_HELPER_CONTAINER_LABEL } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import type { DockerRuntimeOptions } from "./docker-runtime";

export interface Source {
  execFile: NonNullable<DockerRuntimeOptions["execFile"]>;
}
/** The attempt ids release helper containers that count as running name in their label. */
export async function runningReleaseHelperAttempts(
  execFile: Source["execFile"],
  signal: AbortSignal,
): Promise<string[]> {
  const listed = await execFile(
    "docker",
    [
      "container",
      "ls",
      "--all",
      "--no-trunc",
      "--filter",
      `label=${RELEASE_HELPER_CONTAINER_LABEL}`,
      "--format",
      `{{.Label "${RELEASE_HELPER_CONTAINER_LABEL}"}} {{.State}}`,
    ],
    { signal, timeout: 15000, maxBuffer: 65536 },
  );
  return listed.stdout
    .split("\n")
    .map((line) => line.trim().split(" "))
    .filter(
      ([attemptId, state]) => attemptId && services.releaseHelperContainerRunning(state ?? ""),
    )
    .map(([attemptId]) => attemptId as string);
}
