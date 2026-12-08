import { execFile } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { promisify } from "node:util";
import { JSON_SCHEMA, load as loadYaml } from "js-yaml";
import { isComponentId } from "../component-id";
import {
  configurationGenerationComposeFile,
  currentConfigurationGeneration,
  readGenerationImageIds,
} from "./configuration-generation";
import { CORE_SERVICE_ID } from "./core-service-ids";
import {
  composeEnvironment,
  readConfigurationGenerationBase,
  stackComposeArgs,
} from "./deployment";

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
  /**
   * The generation whose compose file created the container, as its Compose
   * provenance names it; null when that cannot be derived.
   */
  revisionId: string | null;
}

/**
 * `docker compose config --hash` of the committed generation `revisionId`,
 * with the project directory of the generation `baseRevisionId`, by service id.
 */
export type ConfigHashReader = (
  infraDir: string,
  revisionId: string,
  baseRevisionId: string,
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
      /** Must name `composeFile` as their only compose file. */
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
 * The Compose arguments of the committed generation `revisionId`, with the
 * `.base-<baseRevisionId>` project directory (its own by default). Compose
 * resolves a relative path inside the generation, such as Traefik's
 * `./traefik/traefik.yml`, against the project directory and hashes the
 * result, so a container keeps matching the base of the generation that
 * created it until it is recreated.
 */
export function generationComposeArgs(
  infraDir: string,
  revisionId: string,
  baseRevisionId: string = revisionId,
): string[] {
  const args = stackComposeArgs({
    infraDir,
    composePath: configurationGenerationComposeFile(infraDir, revisionId),
  });
  if (baseRevisionId === revisionId) return args;
  const index = args.indexOf("--project-directory");
  if (index < 0 || index + 1 >= args.length)
    throw new Error("Generation Compose arguments name no project directory");
  configurationGenerationComposeFile(infraDir, baseRevisionId);
  args[index + 1] = readConfigurationGenerationBase(realpathSync(infraDir), baseRevisionId);
  return args;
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

/** A `ConfigHashReader` that hashes with `generationComposeArgs`. */
export function composeConfigHashReader(run: DockerComposeRun = runDocker): ConfigHashReader {
  return (infraDir, revisionId, baseRevisionId, serviceIds) =>
    readComposeConfigHashes(
      generationComposeArgs(infraDir, revisionId, baseRevisionId),
      serviceIds,
      run,
    );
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

/** Whether `composeArgs` name `composeFile`, and no other, as their compose file. */
function namesOnlyComposeFile(composeArgs: readonly string[], composeFile: string): boolean {
  const files: string[] = [];
  for (let index = 0; index < composeArgs.length; index++) {
    const arg = composeArgs[index] ?? "";
    if (arg === "-f" || arg === "--file") {
      files.push(composeArgs[index + 1] ?? "");
      index++;
    } else if (arg.startsWith("--file=")) files.push(arg.slice("--file=".length));
    else if (arg.startsWith("-f")) files.push(arg.slice(2));
  }
  return files.length === 1 && files[0] === composeFile;
}

/** Whether the generation is retained with its Compose base. */
function retainedBase(infraDir: string, revisionId: string): boolean {
  try {
    configurationGenerationComposeFile(infraDir, revisionId);
    readConfigurationGenerationBase(realpathSync(infraDir), revisionId);
    return true;
  } catch {
    return false;
  }
}

function checkedHashes(
  read: Readonly<Record<string, string>>,
  serviceIds: readonly string[],
): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const id of serviceIds) {
    const hash = read[id];
    if (!hash) throw new Error(`No Compose config hash for service ${id}`);
    hashes[id] = hash;
  }
  return hashes;
}

/**
 * The drift of every service the generation enables. A container of a
 * service the generation does not enable is left out; an enabled service
 * without a container, or without an entry, is `missing`. A service for which
 * the generation recorded no image id is never `image`-drifted.
 *
 * Against a committed generation, each container is hashed with the project
 * directory of the generation that created it. A container whose creating
 * generation is unknown, or no longer retained with its base, gets no entry.
 */
export async function serviceDrift(
  infraDir: string,
  containers: readonly DriftContainer[],
  options: ServiceDriftSource = {},
): Promise<Readonly<Record<string, ServiceDrift>>> {
  let enabled: string[];
  let imageIds: Readonly<Record<string, string>>;
  let readHashes: (running: readonly DriftContainer[]) => Promise<Record<string, string>>;
  if (options.composeFile !== undefined) {
    const { composeArgs, composeFile } = options;
    if (!namesOnlyComposeFile(composeArgs, composeFile))
      throw new Error("Compose arguments do not address the render's compose file");
    const reader = options.readHashes ?? ((args, ids) => readComposeConfigHashes(args, ids));
    enabled = composeServiceIds(composeFile);
    imageIds = options.imageIds;
    readHashes = async (running) => {
      const ids = running.map((container) => container.serviceId);
      return checkedHashes(await reader(composeArgs, ids), ids);
    };
  } else {
    const revisionId = options.revisionId ?? currentConfigurationGeneration(infraDir);
    if (!revisionId) throw new Error("No configuration generation is current");
    const reader = options.readHashes ?? composeConfigHashReader();
    enabled = composeServiceIds(configurationGenerationComposeFile(infraDir, revisionId));
    imageIds = readGenerationImageIds(infraDir, revisionId);
    readHashes = async (running) => {
      const byBase = new Map<string, string[]>();
      for (const container of running) {
        if (container.revisionId === null) continue;
        const ids = byBase.get(container.revisionId) ?? [];
        ids.push(container.serviceId);
        byBase.set(container.revisionId, ids);
      }
      const hashes: Record<string, string> = {};
      for (const [base, ids] of byBase) {
        if (!retainedBase(infraDir, base)) continue;
        Object.assign(hashes, checkedHashes(await reader(infraDir, revisionId, base, ids), ids));
      }
      return hashes;
    };
  }
  const byService = new Map<string, DriftContainer>();
  for (const container of containers) {
    if (byService.has(container.serviceId))
      throw new Error(`Two containers for service ${container.serviceId}`);
    byService.set(container.serviceId, container);
  }
  const running = enabled.flatMap((id) => {
    const container = byService.get(id);
    return container?.containerId ? [container] : [];
  });
  const hashes = running.length > 0 ? await readHashes(running) : {};
  const drift: Record<string, ServiceDrift> = {};
  for (const serviceId of enabled) {
    const container = byService.get(serviceId);
    if (!container?.containerId) {
      drift[serviceId] = "missing";
      continue;
    }
    const hash = hashes[serviceId];
    if (!hash) continue;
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

/** What a converge does with each service, by its drift; every list is sorted. */
export interface ConvergeTargets {
  /** Running services whose definition or image drifted: recreated. */
  converge: string[];
  /** Enabled services without a container: an operator may have removed them, so none is started. */
  missing: string[];
  /** Drifted services whose container does not run: an operator may have stopped them, so none is started. */
  stopped: string[];
  /** Services without a drift reading: whether they drifted is not known, so none is recreated. */
  unread: string[];
  /**
   * data-manager while other services drift too: it coordinates the
   * maintenance that recreates them, so a later converge recreates it alone.
   */
  deferred: string[];
}

/**
 * The services a converge recreates: those whose container runs and whose
 * drift is `definition` or `image`. `serviceIds` are the services a reading
 * covers; one of them without an entry in `drift` is unread.
 */
export function convergeTargets(
  serviceIds: readonly string[],
  drift: Readonly<Record<string, ServiceDrift>>,
  running: ReadonlySet<string>,
): ConvergeTargets {
  const ids = [...new Set([...serviceIds, ...Object.keys(drift)])].sort();
  const drifted = ids.filter((id) => drift[id] === "definition" || drift[id] === "image");
  const converge = drifted.filter((id) => running.has(id));
  const coordinator: string = CORE_SERVICE_ID.dataManager;
  const deferred = converge.includes(coordinator) && converge.length > 1 ? [coordinator] : [];
  return {
    converge: converge.filter((id) => !deferred.includes(id)),
    missing: ids.filter((id) => drift[id] === "missing"),
    stopped: drifted.filter((id) => !running.has(id)),
    unread: ids.filter((id) => !Object.hasOwn(drift, id)),
    deferred,
  };
}
