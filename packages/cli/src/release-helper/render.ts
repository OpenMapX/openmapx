/**
 * The candidate's render of an update: the release helper's own built-in
 * service definitions with the current generation's configuration, the
 * desired selection less the services this release cannot run, the
 * candidate's release pins and the images the PostgreSQL guard holds.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ReleaseUpdateRecord } from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";
import { execa } from "execa";
import { readInfraEnv } from "../lib/infra-env";
import { repoPaths } from "../lib/paths";
import { applyServiceSelection } from "../lib/service-selection";

export interface CandidateRender {
  /** The generation it committed; for a render that was not committed, the generation it was rendered from. */
  revisionId: string;
  composeFile: string;
  /** The image reference of each enabled service, in the order of `enabledServiceIds`. */
  imageReferences: string[];
  enabledServiceIds: string[];
  /** The holds applied, by service id. */
  held: Readonly<Record<string, string>>;
}

const DOCKER_TIMEOUT_MS = 120_000;
const DOCKER_OUTPUT_BYTES = 4 * 1024 * 1024;

/**
 * Runs `docker` with only the variables Compose needs, which the helper set
 * before its first call, and returns its standard output.
 */
export async function helperDocker(args: readonly string[]): Promise<string> {
  const result = await execa("docker", [...args], {
    env: coreServices.composeEnvironment(),
    extendEnv: false,
    timeout: DOCKER_TIMEOUT_MS,
    maxBuffer: DOCKER_OUTPUT_BYTES,
  });
  return typeof result.stdout === "string" ? result.stdout : "";
}

/**
 * Inspects containers listed before with `format`, leaving out each one
 * removed since: one `docker container inspect` line per container that
 * still exists.
 */
export async function inspectListedContainers(
  ids: readonly string[],
  format: string,
): Promise<string[]> {
  const { output } = await coreServices.inspectListedContainers(ids, (listed) =>
    helperDocker(["container", "inspect", "--format", format, ...listed]),
  );
  return output.split(/\r?\n/).filter((line) => line.trim());
}

/**
 * The services the PostgreSQL major guard holds for the candidate: its render
 * without holds names the images each enabled service would run. A
 * candidate image that cannot be inspected refuses apply and resolve; a plan,
 * which runs before the images are pulled, passes `undecided` and leaves it
 * to apply.
 */
export async function candidateEngineHolds(input: {
  rootDir: string;
  update: Pick<ReleaseUpdateRecord, "to">;
  unreadableCandidate?: "refuse" | "undecided";
}): Promise<coreServices.EngineHold[]> {
  const render = await renderCandidate({
    rootDir: input.rootDir,
    update: input.update,
    commit: false,
  });
  try {
    return await coreServices.engineHolds({
      infraDir: repoPaths(input.rootDir).infraDir,
      candidateImages: Object.fromEntries(
        render.enabledServiceIds.map((id, index) => [id, render.imageReferences[index] ?? ""]),
      ),
      run: helperDocker,
      unreadableCandidate: input.unreadableCandidate ?? "refuse",
    });
  } finally {
    rmSync(dirname(render.composeFile), { recursive: true, force: true });
  }
}

export async function renderCandidate(input: {
  rootDir: string;
  update: Pick<ReleaseUpdateRecord, "to">;
  commit: boolean;
  holds?: Readonly<Record<string, string>>;
  /** The guard's holds: each service renders its held image, and a commit records them. */
  engineHolds?: readonly coreServices.EngineHold[];
  /**
   * For a commit: the generation that must still be current when the
   * pointer moves. Another generation made current meanwhile refuses the
   * commit instead of being replaced by one rendered from older inputs.
   */
  expectedCurrentRevisionId?: string;
  /** For a commit: the revision id the generation is committed under; omitted, a fresh one. */
  revisionId?: string;
}): Promise<CandidateRender> {
  const paths = repoPaths(input.rootDir);
  const { infraDir } = paths;
  const { to } = input.update;
  const release = coreServices.parseReleaseManifest(to.manifest, to.imagePrefix);
  if (coreServices.canonicalReleaseManifest(release) !== to.manifest)
    throw new Error("The candidate manifest is not canonical");
  const baseRevisionId = coreServices.currentConfigurationGeneration(infraDir);
  if (!baseRevisionId) throw new Error("No configuration generation is current");
  if (
    input.expectedCurrentRevisionId !== undefined &&
    baseRevisionId !== input.expectedCurrentRevisionId
  )
    throw new Error("Another configuration generation is current");
  const saved = coreServices.readGenerationConfiguration(infraDir, baseRevisionId);
  const authority = await coreServices.captureReleaseServiceAuthority(paths.root);
  const registry = new coreServices.ServiceRegistry({
    rootDir: paths.root,
    builtInServices: authority.services,
  });
  await registry.load();
  // The deployment's settings come from `.env` alone, as Compose reads them:
  // the helper's own environment holds none of them.
  const env = readInfraEnv(paths.root);
  const applied = applyServiceSelection(registry, { rootDir: paths.root, env });
  if (input.holds !== undefined && input.engineHolds !== undefined)
    throw new Error("A render takes either holds or the guard's holds");
  const holds =
    input.holds ??
    Object.fromEntries((input.engineHolds ?? []).map((hold) => [hold.serviceId, hold.heldImage]));
  const held: Record<string, string> = {};
  const services = registry.list().map((service) => {
    const reference = holds[service.manifest.id];
    if (reference === undefined) return service;
    held[service.manifest.id] = reference;
    return {
      ...service,
      manifest: {
        ...service.manifest,
        container: coreServices.heldServiceContainer(service.manifest.container, reference),
      },
    };
  });
  // A hold of a release-pinned service replaces its release pin.
  const pins = coreServices.releaseServiceImages(release) as Readonly<Record<string, string>>;
  const known = new Set(services.map((service) => service.manifest.id));
  const integrationSchemas = coreServices.embeddedBuiltInIntegrationManifests()
    ? coreServices.loadTrustedIntegrationSchemas(paths.root)
    : coreServices.loadIntegrationSchemas(paths.root);
  const configuration = {
    infraDir,
    services,
    integrationSchemas,
    input: {
      domain: saved.domain,
      ...(saved.platform ? { platform: saved.platform } : {}),
      ...(saved.osmQueryPrimaryEngine
        ? { osmQueryPrimaryEngine: saved.osmQueryPrimaryEngine }
        : {}),
      ...(saved.osmQueryAllowPublicOverpass !== undefined
        ? { osmQueryAllowPublicOverpass: saved.osmQueryAllowPublicOverpass }
        : {}),
      ...(saved.transitCredentialsRevision
        ? { transitCredentialsRevision: saved.transitCredentialsRevision }
        : {}),
      selectedRoots: applied.requestedIds,
      serviceConfigs: saved.serviceConfigs.filter((entry) => known.has(entry.serviceId)),
      integrationConfigs: saved.integrationConfigs.filter((entry) =>
        integrationSchemas.has(entry.integrationId),
      ),
      serviceSecrets: saved.serviceSecrets.filter((entry) => known.has(entry.serviceId)),
    },
    allowMissingSelected: applied.source === "default",
    release,
    env,
  };
  const referenceOf = (id: string): string => {
    const service = services.find((entry) => entry.manifest.id === id);
    if (!service) throw new Error(`Rendered service ${id} is not registered`);
    const pinned = service.isBuiltIn && held[id] === undefined ? pins[id] : undefined;
    return pinned ?? coreServices.serviceContainerImageReference(service.manifest.container);
  };
  for (const id of Object.keys(held))
    if (pins[id] !== undefined) throw new Error(`Release-pinned service ${id} cannot be held`);
  if (input.commit) {
    const committed = await coreServices.commitConfigurationGeneration({
      ...configuration,
      ...(input.expectedCurrentRevisionId === undefined
        ? {}
        : { expectedCurrentRevisionId: input.expectedCurrentRevisionId }),
      ...(input.revisionId === undefined ? {} : { revisionId: input.revisionId }),
      ...(to.ociDigest === null ? {} : { releaseOciDigest: to.ociDigest }),
      ...(input.engineHolds === undefined ? {} : { engineHolds: input.engineHolds }),
      imageIds: (references) =>
        coreServices.inspectLocalImageIds(references, (args) => helperDocker(args)),
    });
    return {
      revisionId: committed.revisionId,
      composeFile: coreServices.configurationGenerationComposeFile(infraDir, committed.revisionId),
      imageReferences: committed.enabledServiceIds.map(referenceOf),
      enabledServiceIds: committed.enabledServiceIds,
      held,
    };
  }
  const rendered = coreServices.renderConfiguration(configuration);
  const enabledServiceIds = rendered.resolved.enabled.map((service) => service.manifest.id);
  const directory = mkdtempSync(join(tmpdir(), "openmapx-release-plan-"));
  const composeFile = join(directory, coreServices.GENERATED_COMPOSE_FILE);
  writeFileSync(composeFile, rendered.rendered.composeYaml, { mode: 0o600, flag: "wx" });
  return {
    revisionId: baseRevisionId,
    composeFile,
    imageReferences: enabledServiceIds.map(referenceOf),
    enabledServiceIds,
    held,
  };
}
