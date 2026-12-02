import { services } from "@openmapx/core/server";
import type { OpsRuntime } from "./runtime";
import type { TrustedConfigurationAuthoritySnapshot } from "./trusted-config-runtime";

type ExecFile = (
  file: string,
  args: readonly string[],
  options: { signal: AbortSignal; timeout: number; maxBuffer: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface ExtensionResourcesRuntimeOptions {
  execFile: ExecFile;
  loadAuthority(): Promise<TrustedConfigurationAuthoritySnapshot>;
}

const DOCKER_TIMEOUT_MS = 30_000;
const DOCKER_REMOVE_TIMEOUT_MS = 2 * 60_000;
const MAX_LISTED = 256;
/** A name Docker gives a volume or network. */
const DOCKER_OBJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/;
const COMPOSE_PROJECT_LABEL = "com.docker.compose.project";

function lines(stdout: string): string[] {
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

/**
 * Whether Docker's own labels on an object name exactly this extension in the
 * stack's project. The listing already filters by both; this is read again
 * from the object itself before anything is removed.
 */
function ownedLabels(json: string, extensionId: string): boolean {
  let labels: unknown;
  try {
    labels = JSON.parse(json);
  } catch {
    return false;
  }
  return (
    !!labels &&
    typeof labels === "object" &&
    (labels as Record<string, unknown>)[services.EXTENSION_LABEL] === extensionId &&
    (labels as Record<string, unknown>)[COMPOSE_PROJECT_LABEL] === services.STACK_PROJECT
  );
}

/** `extensionVolumes.remove` and `extensionNetworks.remove`, found by the extension's Docker label. */
export function installExtensionResourcesRuntime(
  runtime: OpsRuntime,
  options: ExtensionResourcesRuntimeOptions,
): void {
  const docker = async (args: string[], signal: AbortSignal, timeout = DOCKER_TIMEOUT_MS) =>
    (await options.execFile("docker", args, { signal, timeout, maxBuffer: 1024 * 1024 })).stdout;
  const labelled = async (
    group: "volume" | "network",
    extensionId: string,
    signal: AbortSignal,
  ) => {
    const names = lines(
      await docker(
        [
          group,
          "ls",
          "--format",
          "{{.Name}}",
          "--filter",
          `label=${services.EXTENSION_LABEL}=${extensionId}`,
          "--filter",
          `label=${COMPOSE_PROJECT_LABEL}=${services.STACK_PROJECT}`,
        ],
        signal,
      ),
    );
    if (names.length > MAX_LISTED || names.some((name) => !DOCKER_OBJECT_NAME.test(name)))
      throw new Error("Docker listed unexpected objects");
    return [...new Set(names)].sort();
  };

  runtime["extensionVolumes.remove"] = async (operation, context) => {
    const { signal } = context;
    const result = {
      removed: [] as string[],
      inUse: [] as string[],
      platformOwned: [] as string[],
    };
    const authority = await options.loadAuthority();
    const builtInVolumes = authority.services
      .filter((service) => service.isBuiltIn)
      .flatMap((service) => (service.manifest.volumes ?? []).map((volume) => volume.name));
    for (const name of await labelled("volume", operation.extensionId, signal)) {
      const labels = await docker(
        ["volume", "inspect", "--format", "{{json .Labels}}", name],
        signal,
      );
      if (!ownedLabels(labels.trim(), operation.extensionId)) continue;
      // A label is only a claim; a built-in's volume is never an extension's.
      if (builtInVolumes.some((volume) => name.endsWith(volume))) {
        result.platformOwned.push(name);
        continue;
      }
      const users = lines(await docker(["ps", "-a", "--filter", `volume=${name}`, "-q"], signal));
      if (users.length > 0) {
        result.inUse.push(name);
        continue;
      }
      await docker(["volume", "rm", name], signal, DOCKER_REMOVE_TIMEOUT_MS);
      result.removed.push(name);
    }
    return result;
  };

  runtime["extensionNetworks.remove"] = async (operation, context) => {
    const { signal } = context;
    const result = { removed: [] as string[], inUse: [] as string[] };
    for (const name of await labelled("network", operation.extensionId, signal)) {
      const [labels = "", containers = ""] = (
        await docker(
          ["network", "inspect", "--format", "{{json .Labels}} {{len .Containers}}", name],
          signal,
        )
      )
        .trim()
        .split(/ (?=\d+$)/);
      if (!ownedLabels(labels, operation.extensionId) || !/^\d+$/.test(containers)) continue;
      if (Number(containers) > 0) {
        result.inUse.push(name);
        continue;
      }
      await docker(["network", "rm", name], signal, DOCKER_REMOVE_TIMEOUT_MS);
      result.removed.push(name);
    }
    return result;
  };
}
