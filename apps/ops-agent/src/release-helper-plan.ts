/**
 * The running agent's identity and mounts, which a release maintenance's
 * helper is launched with (interface version 1).
 */
import type { ReleaseHelperLaunchFacts } from "@openmapx/core/build-artifacts";
import { services } from "@openmapx/core/server";
import { inspectAgentContainer } from "./configuration-handoff";
import type { OwnedServiceResolver } from "./owned-services";
import type { DockerCommandContext, DockerCommandRunner } from "./release-images";

/**
 * The running agent's container: the one running service container of the
 * stack's `ops-agent`, never a `compose run` one-off, which the owned-service
 * inventory also verifies as created by a retained generation with the image
 * that generation names.
 */
export async function agentLaunchFacts(
  runDocker: DockerCommandRunner,
  ownedServices: OwnedServiceResolver,
  rootDir: string,
  context: DockerCommandContext,
): Promise<ReleaseHelperLaunchFacts> {
  const ids = (
    await runDocker(
      [
        "container",
        "ls",
        "--no-trunc",
        "--quiet",
        "--filter",
        `label=com.docker.compose.project=${services.STACK_PROJECT}`,
        "--filter",
        "label=com.docker.compose.service=ops-agent",
        "--filter",
        "label=com.docker.compose.oneoff=False",
        "--filter",
        "status=running",
      ],
      context,
    )
  )
    .split(/\s+/)
    .filter(Boolean);
  const [containerId] = ids;
  const owned = (await ownedServices.inspectOwnedServices(context.signal)).find(
    (row) => row.serviceId === "ops-agent",
  );
  if (
    ids.length !== 1 ||
    !containerId ||
    !/^[a-f0-9]{64}$/.test(containerId) ||
    owned?.containerId !== containerId ||
    owned.state !== "running"
  )
    throw new Error("The running operations agent's container could not be identified");
  const facts = await inspectAgentContainer(runDocker, containerId, rootDir, context.signal);
  if (facts.imageId !== owned.provenance.imageId)
    throw new Error("The running operations agent's container could not be identified");
  return {
    user: facts.user,
    groups: facts.groups,
    dockerSocketSource: facts.dockerSocketSource,
    rootMounts: facts.rootMounts,
  };
}
