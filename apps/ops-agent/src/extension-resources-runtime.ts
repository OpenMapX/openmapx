import {
  createExtensionResources,
  type ExtensionResourcesOptions,
} from "@openmapx/cli/extension-resources";
import { services } from "@openmapx/core/server";
import type { OpsRuntime } from "./runtime";

const DOCKER_TIMEOUT_MS = 30_000;

const HOST_PATH = /^\/(?:[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)?$/;
const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
const CONTAINER_ID = /^[a-f0-9]{64}$/;
/** On every host-directory probe container. */
const PROBE_LABEL = "org.openmapx.probe=host-path";

/**
 * Whether a directory exists on the host, as Docker sees it. The agent's own
 * file system does not show the host's, so it asks Docker to create, without
 * starting, a container that binds the directory the way Compose's long
 * syntax does, which refuses a source that does not exist. A failed create
 * says nothing on its own, so the same create with `control`, a directory the
 * host has (the checkout's infra directory), must succeed first.
 *
 * Every probe container carries `PROBE_LABEL` and is removed on every way out,
 * with its own deadline rather than the operation's signal, which may already
 * be aborted. A create that failed, timed out or was aborted may still have
 * created one, so those remove whatever carries the label.
 */
export function dockerHostPathProbe(
  execFile: ExtensionResourcesOptions["execFile"],
  control: string,
): (source: string, signal: AbortSignal) => Promise<boolean> {
  const docker = async (args: string[], signal: AbortSignal) =>
    (await execFile("docker", args, { signal, timeout: DOCKER_TIMEOUT_MS, maxBuffer: 64 * 1024 }))
      .stdout;
  const cleanupSignal = () => AbortSignal.timeout(DOCKER_TIMEOUT_MS);
  const removeLabelled = async () => {
    const ids = (
      await docker(
        ["container", "ls", "--all", "--quiet", "--no-trunc", "--filter", `label=${PROBE_LABEL}`],
        cleanupSignal(),
      )
    )
      .split("\n")
      .map((id) => id.trim());
    for (const id of ids.filter((candidate) => CONTAINER_ID.test(candidate)))
      await docker(["container", "rm", "-f", id], cleanupSignal()).catch(() => {});
  };
  /** Whether Docker created the container; throws when its answer says neither. */
  const creates = async (source: string, image: string, signal: AbortSignal) => {
    let id: string;
    try {
      id = (
        await docker(
          [
            "container",
            "create",
            services.NO_PULL_FLAG,
            "--label",
            PROBE_LABEL,
            "--network",
            "none",
            "--mount",
            `type=bind,source=${source},target=/openmapx-probe,readonly`,
            "--entrypoint",
            "true",
            image,
          ],
          signal,
        )
      ).trim();
    } catch (error) {
      await removeLabelled().catch(() => {});
      if (signal.aborted) throw error;
      return false;
    }
    if (!CONTAINER_ID.test(id)) {
      await removeLabelled().catch(() => {});
      throw new Error("Docker cannot check host directories");
    }
    await docker(["container", "rm", "-f", id], cleanupSignal()).catch(() =>
      removeLabelled().catch(() => {}),
    );
    return true;
  };
  return async (source, signal) => {
    if (!HOST_PATH.test(source)) return false;
    const image = (
      await docker(
        [
          "container",
          "inspect",
          "--format",
          "{{.Image}}",
          services.serviceContainerName("ops-agent"),
        ],
        signal,
      )
    ).trim();
    if (!IMAGE_ID.test(image) || !(await creates(control, image, signal)))
      throw new Error("Docker cannot check host directories");
    return creates(source, image, signal);
  };
}

export function installExtensionResourcesRuntime(
  runtime: OpsRuntime,
  options: ExtensionResourcesOptions,
): void {
  const resources = createExtensionResources(options);
  runtime["extensionVolumes.inspect"] = (operation, context) =>
    resources.inspectVolumes(operation, context.signal);
  runtime["extensionVolumes.remove"] = (operation, context) =>
    resources.removeVolumes(operation, context.signal);
  runtime["extensionNetworks.remove"] = (operation, context) =>
    resources.removeNetworks(operation, context.signal);
}
