/**
 * The candidate's render of an update: the release helper's own built-in
 * service definitions with the current generation's configuration, the
 * desired selection less the services this release cannot run, the
 * candidate's release pins and the images the PostgreSQL guard holds.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

/** `repository[:tag][@sha256:digest]` as a container definition's image fields. */
function heldContainer(
  container: coreServices.ServiceManifest["container"],
  reference: string,
): coreServices.ServiceManifest["container"] {
  const [named = "", digest, ...extra] = reference.split("@");
  const colon = named.lastIndexOf(":");
  const tagged = colon > named.lastIndexOf("/");
  if (extra.length > 0 || !named) throw new Error(`Invalid held image reference ${reference}`);
  const { digest: _previous, ...rest } = container;
  return {
    ...rest,
    image: tagged ? named.slice(0, colon) : named,
    tag: tagged ? named.slice(colon + 1) : "latest",
    ...(digest ? { digest } : {}),
  };
}

export async function renderCandidate(input: {
  rootDir: string;
  update: Pick<ReleaseUpdateRecord, "to">;
  commit: boolean;
  holds?: Readonly<Record<string, string>>;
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
  const held: Record<string, string> = {};
  const services = registry.list().map((service) => {
    const reference = input.holds?.[service.manifest.id];
    if (reference === undefined) return service;
    held[service.manifest.id] = reference;
    return {
      ...service,
      manifest: {
        ...service.manifest,
        container: heldContainer(service.manifest.container, reference),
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
