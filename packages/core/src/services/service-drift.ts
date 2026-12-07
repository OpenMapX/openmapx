import { execFile } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { promisify } from "node:util";
import { JSON_SCHEMA, load as loadYaml } from "js-yaml";
import { isComponentId } from "../component-id";
import {
  configurationGenerationComposeFile,
  currentConfigurationGeneration,
  readGenerationImageIds,
} from "./configuration-generation";
import { composeEnvironment, stackComposeArgs } from "./deployment";

/**
 * How a service's container differs from a generation: `missing` when the
 * generation enables it and it has no container, `definition` when its
 * Compose config hash differs, `image` when it runs another image than the
 * generation recorded, otherwise `current`. `definition` wins over `image`.
 */
export type ServiceDrift = "current" | "definition" | "image" | "missing";

export interface DriftContainer {
  serviceId: string;
  containerId: string | null;
  imageId: string | null;
  /** The container's `com.docker.compose.config-hash` label. */
  configHash: string | null;
}

/** `docker compose config --hash` of a committed generation, by service id. */
export type ConfigHashReader = (
  infraDir: string,
  revisionId: string,
  serviceIds: readonly string[],
) => Promise<Readonly<Record<string, string>>>;

/** `docker compose <composeArgs> config --hash`, by service id. */
export type ComposeConfigHashReader = (
  composeArgs: readonly string[],
  serviceIds: readonly string[],
) => Promise<Readonly<Record<string, string>>>;

/** Runs `docker` with these arguments and returns its standard output. */
export type DockerComposeRun = (args: readonly string[]) => Promise<string>;

/**
 * What to compare with: a committed generation (the current one when
 * `revisionId` is left out), or a render that was not committed, given as its
 * compose file, the Compose arguments that address it and its image ids.
 */
export type ServiceDriftSource =
  | { composeFile?: undefined; revisionId?: string; readHashes?: ConfigHashReader }
  | {
      composeFile: string;
      revisionId?: undefined;
      composeArgs: readonly string[];
      imageIds: Readonly<Record<string, string>>;
      readHashes?: ComposeConfigHashReader;
    };

const MAX_COMPOSE_BYTES = 2 * 1024 * 1024;
const MAX_HASH_OUTPUT_BYTES = 1024 * 1024;
const HASH_LINE = /^(\S+) ([a-f0-9]{64})$/;

async function runDocker(args: readonly string[]): Promise<string> {
  const { stdout } = await promisify(execFile)("docker", [...args], {
    env: composeEnvironment(),
    timeout: 15_000,
    maxBuffer: MAX_HASH_OUTPUT_BYTES,
    encoding: "utf8",
  });
  return stdout;
}

/**
 * The Compose arguments a committed generation was brought up with: its own
 * compose file and its `.base-<revisionId>` project directory, so the hashes
 * match the labels Compose wrote at `up`.
 */
export function generationComposeArgs(infraDir: string, revisionId: string): string[] {
  return stackComposeArgs({
    infraDir,
    composePath: configurationGenerationComposeFile(infraDir, revisionId),
  });
}

/** `docker compose <composeArgs> config --hash <ids>`, parsed and checked. */
export async function readComposeConfigHashes(
  composeArgs: readonly string[],
  serviceIds: readonly string[],
  run: DockerComposeRun = runDocker,
): Promise<Readonly<Record<string, string>>> {
  if (serviceIds.length === 0) return {};
  if (serviceIds.some((id) => !isComponentId(id)) || new Set(serviceIds).size !== serviceIds.length)
    throw new Error("Invalid service ids for a Compose config hash");
  const stdout = await run([...composeArgs, "config", "--hash", serviceIds.join(",")]);
  if (Buffer.byteLength(stdout) > MAX_HASH_OUTPUT_BYTES)
    throw new Error("Compose config hash output is too large");
  const wanted = new Set(serviceIds);
  const hashes: Record<string, string> = {};
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = HASH_LINE.exec(line.trim());
    const id = match?.[1];
    const hash = match?.[2];
    if (!id || !hash || !wanted.has(id) || Object.hasOwn(hashes, id))
      throw new Error("Unreadable Compose config hash output");
    hashes[id] = hash;
  }
  if (Object.keys(hashes).length !== wanted.size)
    throw new Error("Compose config hash output leaves out a service");
  return hashes;
}

/** A `ConfigHashReader` that hashes with the generation's own Compose arguments. */
export function composeConfigHashReader(run: DockerComposeRun = runDocker): ConfigHashReader {
  return (infraDir, revisionId, serviceIds) =>
    readComposeConfigHashes(generationComposeArgs(infraDir, revisionId), serviceIds, run);
}

/** The services a compose file defines: the services its generation enables. */
function composeServiceIds(file: string): string[] {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > MAX_COMPOSE_BYTES)
    throw new Error(`Unreadable compose file ${file}`);
  const parsed = loadYaml(readFileSync(file, "utf8"), { schema: JSON_SCHEMA }) as
    | { services?: unknown }
    | undefined;
  const value = parsed?.services;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`Compose file ${file} defines no services`);
  const ids = Object.keys(value);
  if (ids.length > 256 || !ids.every(isComponentId))
    throw new Error(`Compose file ${file} defines invalid services`);
  return ids;
}

/**
 * The drift of every service the generation enables. A container of a
 * service the generation does not enable is left out; an enabled service
 * without a container, or without an entry, is `missing`. A service for which
 * the generation recorded no image id is never `image`-drifted.
 */
export async function serviceDrift(
  infraDir: string,
  containers: readonly DriftContainer[],
  options: ServiceDriftSource = {},
): Promise<Readonly<Record<string, ServiceDrift>>> {
  let enabled: string[];
  let imageIds: Readonly<Record<string, string>>;
  let readHashes: (serviceIds: readonly string[]) => Promise<Readonly<Record<string, string>>>;
  if (options.composeFile !== undefined) {
    const { composeArgs } = options;
    const reader = options.readHashes ?? ((args, ids) => readComposeConfigHashes(args, ids));
    enabled = composeServiceIds(options.composeFile);
    imageIds = options.imageIds;
    readHashes = (ids) => reader(composeArgs, ids);
  } else {
    const revisionId = options.revisionId ?? currentConfigurationGeneration(infraDir);
    if (!revisionId) throw new Error("No configuration generation is current");
    const reader = options.readHashes ?? composeConfigHashReader();
    enabled = composeServiceIds(configurationGenerationComposeFile(infraDir, revisionId));
    imageIds = readGenerationImageIds(infraDir, revisionId);
    readHashes = (ids) => reader(infraDir, revisionId, ids);
  }
  const byService = new Map<string, DriftContainer>();
  for (const container of containers) {
    if (byService.has(container.serviceId))
      throw new Error(`Two containers for service ${container.serviceId}`);
    byService.set(container.serviceId, container);
  }
  const running = enabled.filter((id) => byService.get(id)?.containerId);
  const hashes = running.length > 0 ? await readHashes(running) : {};
  const drift: Record<string, ServiceDrift> = {};
  for (const serviceId of enabled) {
    const container = byService.get(serviceId);
    if (!container?.containerId) {
      drift[serviceId] = "missing";
      continue;
    }
    const hash = hashes[serviceId];
    if (!hash) throw new Error(`No Compose config hash for service ${serviceId}`);
    const recordedImage = imageIds[serviceId];
    drift[serviceId] =
      container.configHash !== hash
        ? "definition"
        : recordedImage !== undefined && container.imageId !== recordedImage
          ? "image"
          : "current";
  }
  return drift;
}
