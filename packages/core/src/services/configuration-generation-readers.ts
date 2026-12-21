import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseEnv } from "node:util";
import { JSON_SCHEMA, load as loadYaml } from "js-yaml";
import z from "zod/v4";
import { isComponentId } from "../component-id";
import { type EngineHold, engineHoldSchema } from "../ops/contract";
import { trustedConfigurationPayloadSchema } from "../ops/trusted-config";
import { OSM_QUERY_ENGINES_ENV, parseOsmQueryEngineSeed } from "../utils/osm-query-state";
import { GENERATED_SECRETS_DIRNAME } from "./compose-renderer";
import { serviceConfigEnvName } from "./config-env-names";
import { serviceCredentialVariables } from "./config-resolver";
import {
  appliedGenerationDirectory,
  configurationGenerationComposeFile,
  currentConfigurationGeneration,
  hasGenerations,
  readGenerationFile,
  readOwnGenerationFile,
} from "./configuration-generation-fs";
import {
  type CommitConfigurationOptions,
  type ConfigurationInput,
  type EnvironmentDifference,
  GENERATION_CLI_IMAGE_FILE,
  GENERATION_ENGINE_HOLDS_FILE,
  GENERATION_ENV_RECORD_FILE,
  GENERATION_IMAGES_FILE,
  type GenerationEnvironmentRecord,
  type GenerationRelease,
  IMAGE_ID,
  MAX_GENERATION_BYTES,
  OCI_DIGEST,
  RELEASE_MANIFEST_FILE,
  RELEASE_OCI_DIGEST_FILE,
  RESOLVED_CONFIG_FILE,
  RESOLVED_CONFIG_VERSION,
  REVISION,
  savedOsmQuerySettings,
  UNSAFE,
} from "./configuration-generation-types";
import { CORE_SERVICE_ID } from "./core-service-ids";
import {
  CONFIGURATION_GENERATIONS,
  publishAppliedSelection,
  readOwnedStateFile,
  readServiceSelectionView,
  SERVICE_SELECTION_FILE,
  STACK_PROJECT,
} from "./deployment";
import { type PlatformConfiguration, platformConfigurationSchema } from "./platform-configuration";
import { readCachedReleaseOciDigest } from "./release-cache";
import {
  canonicalReleaseManifest,
  parseReleaseManifest,
  RELEASE_ID_PATTERN,
  type ReleaseManifest,
  releaseManifestDigest,
} from "./release-manifest";
import { releaseRelation } from "./release-order";
import { expandServiceSelection } from "./selection";
import { appliedServiceFilePath } from "./service-file-store";
import {
  TRAEFIK_DYNAMIC_FILE_NAME,
  TRAEFIK_DYNAMIC_GENERATION_DIRECTORY,
  TRAEFIK_ROUTES_FILE,
} from "./traefik-files";
import type { LoadedService } from "./types";

const CLI_IMAGE_REFERENCE = /^(?:local|[a-z0-9._:/-]+@sha256:[a-f0-9]{64})$/;

import { dataUpdateFactsSchema } from "./data-update-plan";
export function readGenerationUpdateFacts(infraDir: string, revisionId: string) {
  const directory = dirname(configurationGenerationComposeFile(infraDir, revisionId));
  const file = join(directory, "data-update.json");
  if (!lstatSync(file, { throwIfNoEntry: false })) return undefined; // pre-selection generation
  return dataUpdateFactsSchema.parse(JSON.parse(readOwnGenerationFile(file, [0o400n])));
}

const generationEnvironmentRecordSchema = z.object({
  version: z.literal(1),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
  names: z.array(z.string().min(1)),
  backupRetentionDays: z.number().int().min(1).max(36500),
});

const recoveryReleaseSchema = z.object({
  release: z.string().regex(RELEASE_ID_PATTERN),
  manifestDigest: z.string().regex(/^[a-f0-9]{64}$/),
});

const generationEngineHoldsSchema = z.object({
  version: z.literal(1),
  holds: z.array(z.object(engineHoldSchema.shape)).max(64),
});

export function measureDeploymentEnvironment(
  infraDir: string,
  services: readonly LoadedService[] = [],
) {
  const bytes = readOwnedStateFile(join(infraDir, ".env"), 1024 * 1024, (contents) => {
    const env = parseEnv(contents.toString("utf8"));
    return serviceCredentialVariables(services).some((name) => Boolean(env[name]));
  });
  if (bytes === null) {
    return { sha256: null, names: [], hostRetention: undefined, parsed: {} };
  }
  const parsed = parseEnv(bytes.toString("utf8"));
  const names = Object.keys(parsed).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { sha256, names, hostRetention: parsed.RETENTION_BACKUP_DAYS, parsed };
}

/**
 * The enabled services of the applied generation, or null before the first
 * render. A generation directory without a current pointer is an error, not
 * "nothing applied". `ignoredIds` are left out of the generation's selection
 * before it is expanded: services this release retired, which a generation an
 * earlier release rendered still names.
 */
export function readAppliedServiceIds(
  infraDir: string,
  services: readonly LoadedService[],
  options: { ignoredIds?: ReadonlySet<string> } = {},
): ReadonlySet<string> | null {
  const applied = readAppliedServiceSelection(infraDir, services, options);
  if (applied && applied.missingIds.length > 0) {
    throw new Error(`Applied service(s) are not installed: ${applied.missingIds.join(", ")}`);
  }
  return applied?.enabledIds ?? null;
}

/**
 * As `readAppliedServiceIds`, but a selected service that is no longer
 * installed is returned in `missingIds` instead of failing: for the API's
 * registry, which treats the list it is baked with the same way, while a
 * failed extension install is rolled back.
 */
export function readAppliedServiceSelection(
  infraDir: string,
  services: readonly LoadedService[],
  options: { ignoredIds?: ReadonlySet<string> } = {},
): { enabledIds: ReadonlySet<string>; missingIds: string[] } | null {
  const active = currentConfigurationGeneration(infraDir);
  if (!active) {
    if (hasGenerations(infraDir)) {
      throw new Error(`${CONFIGURATION_GENERATIONS} has generations but none is current`);
    }
    return null;
  }
  const selected = readGenerationSelectedRoots(infraDir, active);
  const ignored = options.ignoredIds;
  const expanded = expandServiceSelection(
    [...services],
    ignored ? selected.filter((id) => !ignored.has(id)) : selected,
    { allowMissingSelected: false },
  );
  return { enabledIds: new Set(expanded.enabledIds), missingIds: [...expanded.missingIds] };
}

/** The selection roots a generation was rendered with. */
export function readGenerationSelectedRoots(infraDir: string, revisionId: string): string[] {
  const path = join(infraDir, CONFIGURATION_GENERATIONS, revisionId, SERVICE_SELECTION_FILE);
  const metadata = lstatSync(path, { bigint: true });
  const { contents } = readGenerationFile(path, metadata, 64 * 1024, [0o400n, 0o600n]);
  const raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(contents)) as unknown;
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length !== 1) {
    throw new Error(`Malformed applied service selection at ${path}`);
  }
  const selected = (raw as { selected?: unknown }).selected;
  if (!Array.isArray(selected) || selected.some((id) => typeof id !== "string")) {
    throw new Error(`Malformed applied service selection at ${path}`);
  }
  return selected as string[];
}

/** Exact service closure of the frozen generated base. */
export function readAppliedComposeServiceIds(
  infraDir: string,
  expectedRevisionId: string,
): string[] {
  return readAppliedComposeSelection(infraDir, expectedRevisionId).enabledServiceIds;
}

/** Called only under the generation writer, including after an interrupted switch. */
export function repairSelectionView(infraDir: string, env?: CommitConfigurationOptions["env"]) {
  const revisionId = currentConfigurationGeneration(infraDir);
  if (!revisionId) return;
  try {
    if (readServiceSelectionView(infraDir).applied.revisionId === revisionId) return;
  } catch {
    // The pair is absent or incomplete.
  }
  publishAppliedSelection(
    infraDir,
    { revisionId, ...readAppliedComposeSelection(infraDir, revisionId) },
    env,
  );
}

export function readAppliedComposeSelection(infraDir: string, expectedRevisionId: string) {
  if (currentConfigurationGeneration(infraDir) !== expectedRevisionId)
    throw Error("Configuration revision changed");
  const file = configurationGenerationComposeFile(infraDir, expectedRevisionId),
    metadata = lstatSync(file, { bigint: true });
  const { contents } = readGenerationFile(file, metadata, MAX_GENERATION_BYTES, [0o400n, 0o600n]);
  const parsed = loadYaml(new TextDecoder("utf-8", { fatal: true }).decode(contents), {
    schema: JSON_SCHEMA,
  }) as { services?: unknown } | undefined;
  const value = parsed?.services;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Generated service closure unavailable");
  const ids = Object.keys(value);
  if (ids.length > 256 || !ids.every(isComponentId))
    throw Error("Invalid generated service closure");
  // Only project the generated engine IDs and ports. No arbitrary environment
  // values or Compose definitions cross the agent boundary.
  const api = (value as Record<string, { environment?: Record<string, unknown> }>)[
    CORE_SERVICE_ID.api
  ];
  const seed = api?.environment?.[OSM_QUERY_ENGINES_ENV];
  const osmQueryEngines = parseOsmQueryEngineSeed({
    [OSM_QUERY_ENGINES_ENV]: typeof seed === "string" ? seed : undefined,
  }).filter(({ serviceId }) => ids.includes(serviceId));
  return { enabledServiceIds: ids, osmQueryEngines };
}

/**
 * Service settings and secrets of the applied generation for a host-side render.
 */
export function readAppliedConfiguration(
  infraDir: string,
): Omit<ConfigurationInput, "domain" | "selectedRoots"> {
  const generation = appliedGenerationDirectory(infraDir);
  if (!generation) return { serviceConfigs: [], serviceSecrets: [] };
  return readGenerationInputs(infraDir, generation);
}

/** The non-secret configuration a generation was rendered from, as it stores it. */
interface ResolvedConfiguration
  extends Pick<ConfigurationInput, "osmQueryPrimaryEngine" | "osmQueryAllowPublicOverpass"> {
  recoveryRelease?: z.infer<typeof recoveryReleaseSchema>;
  domain: string;
  serviceConfigs: ConfigurationInput["serviceConfigs"];
  platform?: PlatformConfiguration;
}

/** Reads a generation's resolved configuration, refusing any other format version. */
function parseResolvedConfiguration(text: string): ResolvedConfiguration {
  const value = JSON.parse(text) as Record<string, unknown> | null;
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    value.version !== RESOLVED_CONFIG_VERSION ||
    typeof value.domain !== "string" ||
    !Array.isArray(value.serviceConfigs)
  )
    throw new Error(
      `${RESOLVED_CONFIG_FILE} is not a version ${RESOLVED_CONFIG_VERSION} resolved configuration`,
    );
  // A v1 generation can name a channel that Admin used to select. Drop it
  // on disk reads only. The host chooses the release for every new render.
  const platform = value.platform;
  if (platform && typeof platform === "object" && "releaseSelector" in platform)
    delete platform.releaseSelector;
  return value as unknown as ResolvedConfiguration;
}

function readGenerationInputs(
  infraDir: string,
  generation: string,
): Omit<ConfigurationInput, "domain" | "selectedRoots"> {
  // Each file is opened without following links and must be this user's
  // own, as the generation's tree was checked.
  const resolved = parseResolvedConfiguration(
    readOwnGenerationFile(join(generation, RESOLVED_CONFIG_FILE), [0o400n, 0o600n]),
  );
  const serviceSecrets: ConfigurationInput["serviceSecrets"] = [];
  // Only carry saved credentials forward. Both host and release renders
  // re-read mounted host values from the current .env, including removals.
  const names = new Set(readGenerationEnvironmentRecord(infraDir, basename(generation)).names);
  const secretsRoot = join(generation, GENERATED_SECRETS_DIRNAME);
  if (existsSync(secretsRoot)) {
    for (const serviceId of readdirSync(secretsRoot).sort()) {
      const values: Record<string, string> = {};
      for (const key of readdirSync(join(secretsRoot, serviceId)).sort()) {
        if (names.has(serviceConfigEnvName(serviceId, key))) continue;
        values[key] = readOwnGenerationFile(join(secretsRoot, serviceId, key), [0o444n]);
      }
      if (Object.keys(values).length) serviceSecrets.push({ serviceId, values });
    }
  }
  const { osmQueryPrimaryEngine, osmQueryAllowPublicOverpass } =
    trustedConfigurationPayloadSchema.shape;
  return {
    serviceConfigs: resolved.serviceConfigs,
    serviceSecrets,
    ...savedOsmQuerySettings({
      osmQueryPrimaryEngine: osmQueryPrimaryEngine.parse(resolved.osmQueryPrimaryEngine),
      osmQueryAllowPublicOverpass: osmQueryAllowPublicOverpass.parse(
        resolved.osmQueryAllowPublicOverpass,
      ),
    }),
    ...(resolved.platform
      ? { platform: platformConfigurationSchema.parse(resolved.platform) }
      : {}),
  };
}

/** Read only non-secret platform metadata, never service secret files. */
export function readAppliedPlatformConfiguration(
  infraDir: string,
): PlatformConfiguration | undefined {
  const active = currentConfigurationGeneration(infraDir);
  if (!active) return undefined;
  const resolved = parseResolvedConfiguration(
    readFileSync(join(infraDir, CONFIGURATION_GENERATIONS, active, RESOLVED_CONFIG_FILE), "utf8"),
  );
  return resolved.platform === undefined
    ? undefined
    : platformConfigurationSchema.parse(resolved.platform);
}

/** The release cache's registry digest of a release (`sha256:…`), or null. */
export function cachedOciDigest(infraDir: string, manifestDigest: string): string | null {
  try {
    return readCachedReleaseOciDigest(infraDir, manifestDigest);
  } catch {
    return null;
  }
}

/** The release a retained generation pins, or null when it runs the manifests' own tags. */
export function readGenerationRelease(
  infraDir: string,
  revisionId: string,
): GenerationRelease | null {
  const directory = dirname(configurationGenerationComposeFile(infraDir, revisionId));
  let raw: string;
  try {
    raw = readOwnGenerationFile(join(directory, RELEASE_MANIFEST_FILE), [0o400n, 0o600n]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  // The pins were checked against the repository configured at commit; they
  // must still share one image prefix.
  const api = (JSON.parse(raw) as { images?: { api?: unknown } })?.images?.api;
  const manifest = parseReleaseManifest(
    raw,
    typeof api === "string" ? api.slice(0, Math.max(0, api.lastIndexOf("/api@"))) : "",
  );
  if (canonicalReleaseManifest(manifest) !== raw) throw new Error(UNSAFE);
  const manifestDigest = releaseManifestDigest(manifest);
  let recorded: string | null;
  try {
    recorded = readOwnGenerationFile(join(directory, RELEASE_OCI_DIGEST_FILE), [0o400n]).trim();
    if (!OCI_DIGEST.test(recorded)) throw new Error(UNSAFE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    recorded = cachedOciDigest(infraDir, manifestDigest);
  }
  return { manifest, manifestDigest, ociDigest: recorded?.slice("sha256:".length) ?? null };
}

/**
 * The local image each service's reference named when the generation was
 * committed, by service id. A pinned reference names its image by digest; a
 * tag can move later, so this is what the generation's containers run. Empty
 * for a generation committed before its images were present.
 */
export function readGenerationImageIds(
  infraDir: string,
  revisionId: string,
): Readonly<Record<string, string>> {
  const directory = dirname(configurationGenerationComposeFile(infraDir, revisionId));
  let raw: string;
  try {
    raw = readOwnGenerationFile(join(directory, GENERATION_IMAGES_FILE), [0o600n]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const images = (JSON.parse(raw) as { images?: unknown }).images;
  if (
    !images ||
    typeof images !== "object" ||
    Array.isArray(images) ||
    Object.values(images).some((id) => typeof id !== "string" || !IMAGE_ID.test(id))
  )
    throw new Error(UNSAFE);
  return images as Record<string, string>;
}

/**
 * The local image id each reference names now, by service id. A reference
 * whose image is not present is left out.
 */
export async function inspectLocalImageIds(
  references: Readonly<Record<string, string>>,
  docker: (args: string[]) => Promise<string>,
): Promise<Record<string, string>> {
  const byReference = new Map<string, string | null>();
  for (const reference of new Set(Object.values(references))) {
    let id: string | null = null;
    try {
      id = (await docker(["image", "inspect", "--format", "{{.Id}}", reference])).trim();
    } catch {
      /* Not present locally. */
    }
    byReference.set(reference, id && IMAGE_ID.test(id) ? id : null);
  }
  const ids: Record<string, string> = {};
  for (const [serviceId, reference] of Object.entries(references)) {
    const id = byReference.get(reference);
    if (id) ids[serviceId] = id;
  }
  return ids;
}

/** The release the applied generation pins, or null. */
export function readAppliedRelease(infraDir: string): GenerationRelease | null {
  const active = currentConfigurationGeneration(infraDir);
  return active ? readGenerationRelease(infraDir, active) : null;
}

/** A rollback moves the pointer without changing the generation write order. */
export function readRecoveryRelease(infraDir: string) {
  const active = currentConfigurationGeneration(infraDir);
  if (!active) return null;
  const pinned = readGenerationRelease(infraDir, active);
  if (pinned) return { release: pinned.manifest.release, manifestDigest: pinned.manifestDigest };
  const directory = dirname(configurationGenerationComposeFile(infraDir, active));
  const { recoveryRelease } = parseResolvedConfiguration(
    readOwnGenerationFile(join(directory, RESOLVED_CONFIG_FILE), [0o400n, 0o600n]),
  );
  if (recoveryRelease !== undefined) return recoveryReleaseSchema.parse(recoveryRelease);
  // Older pinless generations did not record the release they cleared.
  for (const id of retainedRevisionIds(infraDir)) {
    const retained = readGenerationRelease(infraDir, id);
    if (retained)
      return { release: retained.manifest.release, manifestDigest: retained.manifestDigest };
  }
  return null;
}

/** The CLI image recorded for a retained generation, or `"local"`. */
export function readGenerationCliImage(infraDir: string, revisionId: string): string {
  const directory = dirname(configurationGenerationComposeFile(infraDir, revisionId));
  const raw = readOwnGenerationFile(join(directory, GENERATION_CLI_IMAGE_FILE), [0o400n, 0o600n]);
  if (!raw.endsWith("\n")) throw new Error(UNSAFE);
  const value = raw.slice(0, -1);
  if (!CLI_IMAGE_REFERENCE.test(value)) throw new Error(UNSAFE);
  return value;
}

/**
 * The `.env` hash, sorted variable names and effective backup age for a retained generation.
 * Unknown fields written by a later release are ignored.
 */
export function readGenerationEnvironmentRecord(
  infraDir: string,
  revisionId: string,
): GenerationEnvironmentRecord {
  const directory = dirname(configurationGenerationComposeFile(infraDir, revisionId));
  const raw = readOwnGenerationFile(join(directory, GENERATION_ENV_RECORD_FILE), [0o400n, 0o600n]);
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(UNSAFE);
  }
  const parsed = generationEnvironmentRecordSchema.safeParse(value);
  if (!parsed.success) throw new Error(UNSAFE);
  return parsed.data;
}

/**
 * The services a retained generation holds at an earlier image; empty for a
 * generation without the record. Unknown fields written by a later release
 * are ignored.
 */
export function readGenerationEngineHolds(infraDir: string, revisionId: string): EngineHold[] {
  const directory = dirname(configurationGenerationComposeFile(infraDir, revisionId));
  let raw: string;
  try {
    raw = readOwnGenerationFile(join(directory, GENERATION_ENGINE_HOLDS_FILE), [0o400n, 0o600n]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(UNSAFE);
  }
  const parsed = generationEngineHoldsSchema.safeParse(value);
  if (!parsed.success) throw new Error(UNSAFE);
  return parsed.data.holds;
}

/**
 * The image reference and the Docker names of the named volumes of each
 * service a retained generation renders, by service id.
 */
export function readGenerationServiceVolumes(
  infraDir: string,
  revisionId: string,
): Record<string, { image: string | null; volumes: string[] }> {
  const file = configurationGenerationComposeFile(infraDir, revisionId);
  return composeServiceVolumes(readOwnGenerationFile(file, [0o400n, 0o600n]));
}

/** Docker volume identities from either a candidate or a retained Compose render. */
export function composeServiceVolumes(
  yaml: string,
): Record<string, { image: string | null; volumes: string[] }> {
  const parsed = loadYaml(yaml, {
    schema: JSON_SCHEMA,
  }) as
    | {
        name?: unknown;
        services?: Record<string, { image?: unknown; volumes?: unknown }>;
        volumes?: Record<string, { name?: unknown } | null>;
      }
    | undefined;
  const project = typeof parsed?.name === "string" ? parsed.name : STACK_PROJECT;
  const declared = parsed?.volumes ?? {};
  const dockerName = (key: string): string | null => {
    if (!Object.hasOwn(declared, key)) return null;
    const name = declared[key]?.name;
    return typeof name === "string" ? name : `${project}_${key}`;
  };
  const services: Record<string, { image: string | null; volumes: string[] }> = {};
  for (const [serviceId, definition] of Object.entries(parsed?.services ?? {})) {
    const entries = Array.isArray(definition?.volumes) ? definition.volumes : [];
    const volumes = entries.flatMap((entry: unknown) => {
      const source =
        typeof entry === "string"
          ? entry.split(":")[0]
          : entry && typeof entry === "object" && (entry as { type?: unknown }).type === "volume"
            ? (entry as { source?: unknown }).source
            : undefined;
      const name = typeof source === "string" ? dockerName(source) : null;
      return name === null ? [] : [name];
    });
    services[serviceId] = {
      image: typeof definition?.image === "string" ? definition.image : null,
      volumes: [...new Set(volumes)],
    };
  }
  return services;
}

/** Reports whether `infra/docker/.env` changed since a generation and which variable names were added or removed. */
export function environmentDifference(infraDir: string, revisionId: string): EnvironmentDifference {
  const recorded = readGenerationEnvironmentRecord(infraDir, revisionId);
  const current = measureDeploymentEnvironment(infraDir);
  const recordedNames = new Set(recorded.names);
  const currentNames = new Set(current.names);
  return {
    changed: recorded.sha256 !== current.sha256,
    added: current.names.filter((name) => !recordedNames.has(name)),
    removed: recorded.names.filter((name) => !currentNames.has(name)),
  };
}

/** Complete generation directories, newest rendered configuration first. */
export function retainedRevisionIds(infraDir: string): string[] {
  const generations = join(infraDir, CONFIGURATION_GENERATIONS);
  return readdirSync(generations)
    .filter((name) => REVISION.test(name))
    .map((name) => ({
      name,
      writtenAt: lstatSync(join(generations, name, RESOLVED_CONFIG_FILE)).mtimeMs,
    }))
    .sort((a, b) => b.writtenAt - a.writtenAt || a.name.localeCompare(b.name))
    .map(({ name }) => name);
}

/**
 * The newest retained generation, other than `revisionId`, that pins a
 * release older than the one it pins (`releaseRelation` is `older`), or null
 * when none is retained or `revisionId` pins none: the configuration that was
 * applied with the previous release. A generation of a newer release, such as
 * the one a revert left, is never the target, so this never goes forward.
 * Generations without pins, left by clearing the pin, are skipped. A
 * generation's age is that of its rendered files, which are never written again.
 */
export function readPreviousReleaseGeneration(infraDir: string, revisionId: string): string | null {
  const current = readGenerationRelease(infraDir, revisionId);
  if (!current) return null;
  for (const name of retainedRevisionIds(infraDir)) {
    if (name === revisionId) continue;
    const other = readGenerationRelease(infraDir, name);
    if (other && releaseRelation(current, other) === "older") return name;
  }
  return null;
}

/**
 * What a retained generation was rendered from: its domain, configuration,
 * secrets, selection and release, to render it again.
 */
export function readGenerationConfiguration(
  infraDir: string,
  revisionId: string,
): ConfigurationInput & { release: ReleaseManifest | null } {
  const directory = dirname(configurationGenerationComposeFile(infraDir, revisionId));
  const { domain } = parseResolvedConfiguration(
    readOwnGenerationFile(join(directory, RESOLVED_CONFIG_FILE), [0o400n, 0o600n]),
  );
  const selection = JSON.parse(
    readOwnGenerationFile(join(directory, SERVICE_SELECTION_FILE), [0o400n, 0o600n]),
  ) as { selected?: unknown };
  if (!Array.isArray(selection.selected) || selection.selected.some((id) => typeof id !== "string"))
    throw new Error(UNSAFE);
  return {
    ...readGenerationInputs(infraDir, directory),
    domain,
    selectedRoots: selection.selected as string[],
    release: readGenerationRelease(infraDir, revisionId)?.manifest ?? null,
  };
}

/**
 * The host path of a release file of `serviceId` as the applied generation
 * mounts it, for a build that must read the same bytes (OTP, Pelias).
 */
export function appliedServiceFile(infraDir: string, serviceId: string, path: string): string {
  const revisionId = currentConfigurationGeneration(infraDir);
  return appliedServiceFilePath(
    infraDir,
    revisionId ? join(infraDir, CONFIGURATION_GENERATIONS, revisionId) : null,
    serviceId,
    path,
  );
}

/**
 * The Traefik dynamic files a generation's commit published, by name, and its
 * routes; null for a generation committed before they were kept.
 */
export function readGenerationTraefikDynamic(
  infraDir: string,
  revisionId: string,
): { files: Map<string, Buffer>; routes: Buffer } | null {
  // Validates the generation tree: owned, private, no links.
  const directory = join(
    dirname(configurationGenerationComposeFile(infraDir, revisionId)),
    TRAEFIK_DYNAMIC_GENERATION_DIRECTORY,
  );
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const files = new Map<string, Buffer>();
  let routes: Buffer | undefined;
  for (const name of names) {
    if (!TRAEFIK_DYNAMIC_FILE_NAME.test(name)) throw new Error(UNSAFE);
    const path = join(directory, name);
    const { contents } = readGenerationFile(
      path,
      lstatSync(path, { bigint: true }),
      MAX_GENERATION_BYTES,
      [0o400n, 0o600n],
    );
    if (name === TRAEFIK_ROUTES_FILE) routes = contents;
    else files.set(name, contents);
  }
  if (!routes)
    throw new Error(`Generation ${revisionId} keeps Traefik dynamic files without routes`);
  return { files, routes };
}
