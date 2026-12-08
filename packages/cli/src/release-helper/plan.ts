/**
 * `plan` mode: render the candidate without committing it and report the
 * images it pins and the services the update will recreate. It runs without a
 * lease and changes nothing on the instance but its own `plan.json`.
 */
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  RELEASE_PLAN_ENTRIES,
  type ReleasePlanAttempt,
  type ReleasePlanRecord,
  releasePlanRecordSchema,
} from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { candidateEngineHolds, helperDocker, renderCandidate } from "./render";

const PINNED_REFERENCE = releasePlanRecordSchema.shape.images.element;
const CONFIG_HASH = /^[a-f0-9]{64}$/;
const REVISION = /^cfg1_[A-Za-z0-9_-]{43}$/;
const CONTAINER_FORMAT =
  '{"id":{{json .Id}},"image":{{json .Image}},"labels":{{json .Config.Labels}}}';

/** The stack's service containers, as `serviceDrift` compares them. */
export async function stackContainers(): Promise<coreServices.DriftContainer[]> {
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
  if (ids.length > 512 || ids.some((id) => !/^[a-f0-9]{64}$/.test(id)))
    throw new Error("Unreadable container list");
  const containers: coreServices.DriftContainer[] = [];
  for (const line of (
    await helperDocker(["container", "inspect", "--format", CONTAINER_FORMAT, ...ids])
  ).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const value = JSON.parse(line) as {
      id?: unknown;
      image?: unknown;
      labels?: Record<string, unknown> | null;
    };
    const labels = value.labels ?? {};
    const serviceId = labels["com.docker.compose.service"];
    // A one-off `compose run` container is not the service's container.
    if (typeof serviceId !== "string" || labels["com.docker.compose.oneoff"] === "True") continue;
    const configHash = labels["com.docker.compose.config-hash"];
    const files = labels["com.docker.compose.project.config_files"];
    const [file, ...others] = typeof files === "string" ? files.split(",") : [];
    const revisionId = file && others.length === 0 ? dirname(file).split("/").at(-1) : undefined;
    containers.push({
      serviceId,
      containerId: typeof value.id === "string" ? value.id : null,
      imageId: typeof value.image === "string" ? value.image : null,
      configHash:
        typeof configHash === "string" && CONFIG_HASH.test(configHash) ? configHash : null,
      revisionId:
        revisionId &&
        REVISION.test(revisionId) &&
        file?.endsWith(`/${coreServices.GENERATED_COMPOSE_FILE}`)
          ? revisionId
          : null,
    });
  }
  return containers;
}

/**
 * The plan of the candidate `attempt` names, written as `plan.json` beside
 * the attempt. `recreate` is every enabled service whose Compose config hash
 * differs between the current generation and the candidate (both hashed with
 * the same project directory) or that the candidate adds, every one whose
 * container has drifted from the current generation or whose drift cannot be
 * read, and the release-pinned services, in the order an update replaces them.
 */
export async function runPlanMode(input: {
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
    const drift = await coreServices.serviceDrift(infraDir, await stackContainers(), {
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
    coreServices.writeReleaseRecordAtomically(
      join(
        coreServices.releasePlanDirectory(infraDir, input.attempt.to.manifestDigest),
        "plan.json",
      ),
      plan,
    );
    return releasePlanRecordSchema.parse(plan);
  } finally {
    rmSync(dirname(render.composeFile), { recursive: true, force: true });
  }
}
