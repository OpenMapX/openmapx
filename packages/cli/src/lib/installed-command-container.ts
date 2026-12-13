import { readFileSync } from "node:fs";
import { services } from "@openmapx/core/server";
import { stackContainers } from "../release-helper/plan";
import { helperDocker } from "../release-helper/render";

/** A configuration change can leave an older container running. Require this
 * installation's exact applied image and return the full ID for docker exec. */
export async function installedCommandContainer(
  infraDir: string,
  serviceId: "api" | "ops-agent",
): Promise<string | null> {
  const revision = services.currentConfigurationGeneration(infraDir);
  if (!revision) return null;
  const file = services.configurationGenerationComposeFile(infraDir, revision);
  const reference = services.configurationImageReference(readFileSync(file, "utf8"), serviceId);
  const pin = services.readServiceReleaseImageSelection(infraDir, serviceId).imageReference;
  if (pin !== null && pin !== reference) return null;
  const containers = (await stackContainers(infraDir)).filter((c) => c.serviceId === serviceId);
  const container = containers[0];
  const id = container?.containerId;
  if (containers.length !== 1 || !container || !id || !/^[0-9a-f]{64}$/.test(id)) return null;
  const image = await helperDocker(["image", "inspect", "--format", "{{.Id}}", reference]);
  if (!/^sha256:[0-9a-f]{64}$/.test(image) || image !== container.imageId) return null;
  const status = await helperDocker([
    "container",
    "inspect",
    "--format",
    "{{.State.Health.Status}}",
    id,
  ]);
  if (status !== "healthy" || services.currentConfigurationGeneration(infraDir) !== revision)
    return null;
  return id;
}

/** Docker can leave the in-container process running after its client exits.
 * Keep listeners until execa settles so signal-exit cannot re-raise the
 * interrupt before the caller records the uncertain outcome. */
export async function withInstalledCommandSignals<T>(
  parent: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const interrupted = new AbortController();
  const stop = () => interrupted.abort();
  const signal = parent ? AbortSignal.any([parent, interrupted.signal]) : interrupted.signal;
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    signal.throwIfAborted();
    const result = await run(signal);
    signal.throwIfAborted();
    return result;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}
