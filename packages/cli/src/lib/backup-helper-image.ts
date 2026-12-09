/**
 * The image that writes and restores a backup's tar archives: the operations
 * agent's own image, which is always local. Each source names it by image id
 * or by digest, never by a tag that could move or need a pull.
 */
import { services as coreServices } from "@openmapx/core/server";
import { execa } from "execa";
import { runsInAgent } from "./agent-integrations";
import { cliProcessOptions } from "./execution-deadline";
import { ownContainerId } from "./host-attempt-takeover";

export const BACKUP_HELPER_IMAGE_PATTERN =
  /^(?:sha256:[a-f0-9]{64}|[a-z0-9][a-z0-9._/:-]*@sha256:[a-f0-9]{64})$/;

/** The agent's service id, the only container whose image may write archives. */
const AGENT_SERVICE_ID = "ops-agent";
const OWN_IMAGE_FORMAT = '{{.Image}} {{index .Config.Labels "com.docker.compose.service"}}';

export type DockerRunner = (args: string[]) => Promise<{ exitCode: number; stdout: string }>;

async function defaultDocker(args: string[]): Promise<{ exitCode: number; stdout: string }> {
  const result = await execa("docker", args, { ...cliProcessOptions(15_000), reject: false });
  return { exitCode: result.exitCode ?? 1, stdout: String(result.stdout ?? "") };
}

/** The image id of the agent's own running container, or null when this is no agent container. */
async function ownAgentImage(runner: DockerRunner, mountinfo?: string): Promise<string | null> {
  const id = await ownContainerId({
    ...(mountinfo === undefined ? {} : { mountinfo }),
    inspectId: async (candidate) => {
      const result = await runner(["container", "inspect", "--format", "{{.Id}}", candidate]);
      return result.exitCode === 0 ? result.stdout.trim() : null;
    },
  });
  if (!id) return null;
  const result = await runner(["container", "inspect", "--format", OWN_IMAGE_FORMAT, id]);
  if (result.exitCode !== 0) return null;
  const [image, service, ...rest] = result.stdout.trim().split(" ");
  return rest.length === 0 && service === AGENT_SERVICE_ID && image ? image : null;
}

/** The `ops-agent` image the current generation recorded, or null before one was recorded. */
function generationAgentImage(infraDir: string): string | null {
  const current = coreServices.currentConfigurationGeneration(infraDir);
  if (!current) return null;
  return coreServices.readGenerationImageIds(infraDir, current)[AGENT_SERVICE_ID] ?? null;
}

/**
 * The ops-agent image that writes and restores tar archives: an image id, or
 * a digest-pinned reference under the launcher. In order: the launcher's own
 * image (`OPENMAPX_LAUNCHER_IMAGE`, the host CLI's image, which is local
 * because the CLI runs from it); inside the agent, the image of its own
 * running container; the `ops-agent` image the current generation recorded.
 * A source that names no pinned image is passed over.
 */
export async function resolveBackupHelperImage(
  infraDir: string,
  runner: DockerRunner = defaultDocker,
  options: { mountinfo?: string } = {},
): Promise<string> {
  const pinned = (image: string | null | undefined) =>
    image && BACKUP_HELPER_IMAGE_PATTERN.test(image) ? image : null;
  const launcher = pinned(process.env.OPENMAPX_LAUNCHER_IMAGE?.trim());
  if (launcher) return launcher;
  if (runsInAgent()) {
    const own = pinned(await ownAgentImage(runner, options.mountinfo));
    if (own) return own;
  }
  const recorded = pinned(generationAgentImage(infraDir));
  if (recorded) return recorded;
  throw new Error("No pinned helper image is available; render the stack first");
}
