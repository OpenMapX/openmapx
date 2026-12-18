import { join } from "node:path";
import type { OpsJobState, OpsOperation } from "@openmapx/core/ops";
import type { DockerCommandRunner } from "../../../packages/cli/src/lib/release-images";

const MOUNT_PATH = /^\/[^,\n\r]*$/;
/** More would be no layout this release mounts. */
const MAX_ROOT_MOUNTS = 16;
/** What the helper container needs to act with exactly the agent's authority. */
export interface AgentContainerFacts {
  imageId: string;
  user: string;
  groups: string[];
  dockerSocketSource: string;
  /**
   * The agent's bind mounts at or under `rootDir`, outermost first: `infra/docker`
   * with its runtime directories. The helper gets the same, so it sees what the
   * agent sees.
   */
  rootMounts: AgentRootMount[];
}

interface AgentRootMount {
  source: string;
  target: string;
  readOnly: boolean;
}

function parseJson(output: string): unknown {
  return JSON.parse(output.trim()) as unknown;
}

/**
 * Reads the running agent's image, identity and the host sources of its Docker
 * socket and root mounts. The agent's environment is not read here and never
 * reaches the helper: it runs Compose with its image's environment and `.env`.
 */
export async function inspectAgentContainer(
  runDocker: DockerCommandRunner,
  containerId: string,
  rootDir: string,
  signal: AbortSignal,
): Promise<AgentContainerFacts> {
  const context = { signal, emitLog: () => {} };
  const inspect = async (format: string) =>
    runDocker(["container", "inspect", "--format", format, containerId], context);
  const imageId = (await inspect("{{.Image}}")).trim();
  const user = (await inspect("{{.Config.User}}")).trim();
  const groups = parseJson(await inspect("{{json .HostConfig.GroupAdd}}"));
  const mounts = parseJson(await inspect("{{json .Mounts}}"));
  const strings = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((entry) => typeof entry === "string");
  if (
    !/^sha256:[a-f0-9]{64}$/.test(imageId) ||
    !/^[0-9]+(?::[0-9]+)?$/.test(user) ||
    !(groups === null || strings(groups)) ||
    !Array.isArray(mounts)
  ) {
    throw new Error("Operations agent container rejected");
  }
  const entries = mounts as Array<{
    Type?: unknown;
    Source?: unknown;
    Destination?: unknown;
    RW?: unknown;
  }>;
  const path = (value: unknown): value is string =>
    typeof value === "string" && MOUNT_PATH.test(value);
  const source = (destination: string): string => {
    const mount = entries.find((entry) => entry.Destination === destination);
    if (!path(mount?.Source)) throw new Error("Operations agent container rejected");
    return mount.Source;
  };
  const rootMounts = entries
    .filter(
      (entry) =>
        typeof entry.Destination === "string" &&
        (entry.Destination === rootDir || entry.Destination.startsWith(`${rootDir}/`)),
    )
    .map((entry) => {
      if (entry.Type !== "bind" || !path(entry.Source) || !path(entry.Destination)) {
        throw new Error("Operations agent container rejected");
      }
      return { source: entry.Source, target: entry.Destination, readOnly: entry.RW !== true };
    })
    .sort((left, right) => left.target.length - right.target.length);
  // The helper reads and writes the agent's state, and Compose reads .env:
  // one writable mount must hold the state directory, and one hold .env.
  const covering = (target: string) =>
    rootMounts.filter((mount) => target === mount.target || target.startsWith(`${mount.target}/`));
  const state = join(rootDir, "infra", "docker", "state");
  if (
    rootMounts.length === 0 ||
    rootMounts.length > MAX_ROOT_MOUNTS ||
    covering(state).at(-1)?.readOnly !== false ||
    covering(join(rootDir, "infra", "docker", ".env")).length === 0
  ) {
    throw new Error("Operations agent container rejected");
  }
  return {
    imageId,
    user,
    groups: groups ?? [],
    dockerSocketSource: source("/var/run/docker.sock"),
    rootMounts,
  };
}

/** Live server jobs are the source; caller-supplied counts are never host
 * authority. Active byte streams are added separately by the actual store. */
export function blocksAgentReplacement(kind: OpsOperation["kind"], state: OpsJobState): boolean {
  return (
    ["queued", "running", "termination_pending"].includes(state) &&
    kind !== "service.logs.follow" &&
    kind !== "system.diagnostics"
  );
}
