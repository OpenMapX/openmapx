/**
 * `plan` mode: render the candidate without committing it and report the
 * images it pins and the services the update will recreate. Only a separate
 * helper process writes its result beside the plan request.
 */
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isComponentId } from "@openmapx/core/component-id";
import {
  RELEASE_PLAN_ENTRIES,
  type ReleasePlanAttempt,
  type ReleasePlanRecord,
  releasePlanRecordSchema,
} from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import {
  candidateEngineHolds,
  helperDocker,
  inspectListedContainers,
  renderCandidate,
} from "./render";

const PINNED_REFERENCE = releasePlanRecordSchema.shape.images.element;
const REVISION = /^cfg1_[A-Za-z0-9_-]{43}$/;
const CONTAINER_ID = /^[a-f0-9]{64}$/;
const UNREADABLE = "Unreadable container list";
const CONTAINER_FORMAT =
  '{"id":{{json .Id}},"image":{{json .Image}},"labels":{{json .Config.Labels}}}';

/**
 * The generation of this installation (`infra`, canonical) that a stack
 * command created a container from, as Compose labels it; null when the
 * labels name anything else. A stack command names the generation's own
 * compose file, canonical and alone, and its Compose base as the project
 * directory (`stackComposeArgs`), which is a link to the generation itself.
 * The path is compared as written, so a generation no longer retained still
 * names its container's.
 */
export function generationOf(
  infra: string,
  configFiles: unknown,
  workingDir: unknown,
): string | null {
  if (typeof configFiles !== "string" || typeof workingDir !== "string") return null;
  const revisionId = basename(dirname(configFiles));
  if (!REVISION.test(revisionId)) return null;
  const generation = join(infra, coreServices.CONFIGURATION_GENERATIONS, revisionId);
  if (configFiles !== join(generation, coreServices.GENERATED_COMPOSE_FILE)) return null;
  return workingDir === coreServices.configurationGenerationBasePath(infra, revisionId) ||
    workingDir === generation
    ? revisionId
    : null;
}

/**
 * The stack's service containers, as `serviceDrift` compares them. Compose
 * counts a container of the stack's project as a service's when it is
 * labelled with the service and `oneoff=False`; any other, such as a one-off
 * `compose run`, is left out. Every service container must have been created
 * from a generation of the installation at `infraDir`. One that was not, by
 * its labels, is still the container Compose would replace or remove for its
 * service, so this throws, naming it, before any caller can act on it.
 */
export async function stackContainers(infraDir: string): Promise<coreServices.DriftContainer[]> {
  const infra = realpathSync(infraDir);
  const ids = (
    await helperDocker([
      "container",
      "ls",
      "--all",
      "--no-trunc",
      "--quiet",
      "--filter",
      `label=com.docker.compose.project=${coreServices.STACK_PROJECT}`,
    ])
  )
    .split(/\s+/)
    .filter(Boolean);
  if (ids.length === 0) return [];
  if (
    ids.length > 512 ||
    ids.some((id) => !CONTAINER_ID.test(id)) ||
    new Set(ids).size < ids.length
  )
    throw new Error(UNREADABLE);
  const listed = new Set(ids);
  const inspected = new Set<string>();
  const containers: coreServices.DriftContainer[] = [];
  const readLabelHash = coreServices.composeLabelHashReader(helperDocker);
  for (const line of await inspectListedContainers(ids, CONTAINER_FORMAT)) {
    const value = JSON.parse(line) as { id?: unknown; image?: unknown; labels?: unknown };
    const id = value.id;
    const labels = value.labels as Record<string, unknown> | null | undefined;
    // Docker inspects each listed container once, a container of the project.
    if (
      typeof id !== "string" ||
      !listed.has(id) ||
      inspected.has(id) ||
      !labels ||
      typeof labels !== "object" ||
      Array.isArray(labels) ||
      labels["com.docker.compose.project"] !== coreServices.STACK_PROJECT
    )
      throw new Error(UNREADABLE);
    inspected.add(id);
    const serviceId = labels["com.docker.compose.service"];
    // Not a container Compose would act on for a service.
    if (serviceId === undefined || labels["com.docker.compose.oneoff"] !== "False") continue;
    const service = typeof serviceId === "string" && isComponentId(serviceId) ? serviceId : null;
    const revisionId =
      service === null
        ? null
        : generationOf(
            infra,
            labels["com.docker.compose.project.config_files"],
            labels["com.docker.compose.project.working_dir"],
          );
    if (service === null || revisionId === null)
      throw new Error(
        `The container ${id.slice(0, 12)} carries the Compose labels of ${service === null ? "a service" : `the service ${service}`} but was not created from this installation's configuration, so nothing acts on it. Check where it came from and remove it, then try again.`,
      );
    containers.push({
      serviceId: service,
      containerId: id,
      imageId: typeof value.image === "string" ? value.image : null,
      configHash: await readLabelHash(labels),
      revisionId,
    });
  }
  return containers;
}

/** Re-read ownership on every attempt. A stopped service still holds its mounts. */
export async function retireLegacyAgent(infraDir: string, beforeEffect: () => void): Promise<void> {
  for (const container of await stackContainers(infraDir)) {
    if (container.serviceId !== "ops-agent") continue;
    if (!container.containerId) throw new Error("Cannot identify the legacy operations container");
    beforeEffect();
    await helperDocker(["stop", container.containerId]);
    beforeEffect();
    await helperDocker(["rm", container.containerId]);
  }
}

/**
 * The plan of the candidate `attempt` names. `recreate` is every enabled service whose Compose config hash
 * differs between the current generation and the candidate (both hashed with
 * the same project directory) or that the candidate adds, every one whose
 * container has drifted from the current generation or whose drift cannot be
 * read, and the release-pinned services, in the order an update replaces them.
 */
export async function buildReleasePlan(input: {
  rootDir: string;
  attempt: ReleasePlanAttempt;
}): Promise<ReleasePlanRecord> {
  const infraDir = join(input.rootDir, "infra", "docker");
  const update = { to: input.attempt.to };
  // The images are pulled after the plan, so a changed image is usually not
  // local yet. Its service is left undecided: the plan lists the image to pull
  // and names the service in `recreate`. Apply decides the hold with the pulled
  // image; for such a service this plan is only a preview.
  const engineHolds = await candidateEngineHolds({
    rootDir: input.rootDir,
    update,
    unreadableCandidate: "undecided",
  });
  const render = await renderCandidate({
    rootDir: input.rootDir,
    update,
    commit: false,
    engineHolds,
  });
  try {
    const currentFile = coreServices.configurationGenerationComposeFile(
      infraDir,
      render.revisionId,
    );
    const currentIds = new Set(
      coreServices.readAppliedComposeServiceIds(infraDir, render.revisionId),
    );
    const compared = render.enabledServiceIds.filter((id) => currentIds.has(id));
    // Compose resolves relative paths against the project directory; it
    // stays empty and owner-only.
    mkdirSync(join(infraDir, coreServices.PLAN_COMPOSE_PROJECT_DIRECTORY), {
      recursive: true,
      mode: 0o700,
    });
    const [before, after] = await Promise.all([
      coreServices.readComposeConfigHashes(
        coreServices.planComposeArgs(infraDir, currentFile),
        compared,
        helperDocker,
      ),
      coreServices.readComposeConfigHashes(
        coreServices.planComposeArgs(infraDir, render.composeFile),
        compared,
        helperDocker,
      ),
    ]);
    const drift = await coreServices.serviceDrift(infraDir, await stackContainers(infraDir), {
      revisionId: render.revisionId,
      readHashes: coreServices.composeConfigHashReader(helperDocker),
    });
    const enabled = new Set(render.enabledServiceIds);
    // A service whose drift cannot be read is recreated, as apply does.
    const recreate = new Set<string>(
      render.enabledServiceIds.filter(
        (id) => !currentIds.has(id) || before[id] !== after[id] || drift[id] !== "current",
      ),
    );
    for (const id of coreServices.RELEASE_PINNED_SERVICE_IDS) if (enabled.has(id)) recreate.add(id);
    if (recreate.size > RELEASE_PLAN_ENTRIES)
      throw new Error("The update would recreate more services than a plan can name");
    const images = [
      ...new Set(
        render.imageReferences.filter((reference) => PINNED_REFERENCE.safeParse(reference).success),
      ),
    ];
    if (images.length > RELEASE_PLAN_ENTRIES)
      throw new Error("The candidate pins more images than a plan can name");
    const plan: ReleasePlanRecord = {
      version: input.attempt.version,
      images,
      recreate: coreServices.selfUpdateServiceOrder([...recreate]),
    };
    return releasePlanRecordSchema.parse(plan);
  } finally {
    rmSync(dirname(render.composeFile), { recursive: true, force: true });
  }
}

/** Return the plan to the caller. */
export async function runPlanMode(input: {
  rootDir: string;
  attempt: ReleasePlanAttempt;
}): Promise<ReleasePlanRecord> {
  const plan = await buildReleasePlan(input);
  const infraDir = join(input.rootDir, "infra", "docker");
  const directory = coreServices.releasePlanDirectory(infraDir, input.attempt.to.manifestDigest);
  coreServices.writeReleaseRecordAtomically(join(directory, "plan.json"), plan);
  return plan;
}
