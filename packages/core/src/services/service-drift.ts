import { execFile } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { promisify } from "node:util";
import { JSON_SCHEMA, load as loadYaml } from "js-yaml";
import { isComponentId } from "../component-id";
import {
  configurationGenerationComposeFile,
  currentConfigurationGeneration,
  readGenerationImageIds,
} from "./configuration-generation";
import { CORE_SERVICE_ID, PROTECTED_CONFIGURATION_SERVICE_IDS } from "./core-service-ids";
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
  /** The container's config hash, null when unreadable or from another Compose version. */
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

/** A checkout CLI or an earlier release may have used a different Compose
 * hash algorithm. Probe the reader once per inventory, using its Docker runner. */
export function composeLabelHashReader(run: (args: string[]) => Promise<string>) {
  let version: Promise<string | null> | undefined;
  const normalize = (value: unknown) =>
    typeof value === "string" ? /^v?(\d+\.\d+\.\d+(?:[-+][\w.+-]+)?)$/.exec(value)?.[1] : undefined;
  return async (labels: Record<string, unknown>): Promise<string | null> => {
    const hash = labels["com.docker.compose.config-hash"];
    const writer = normalize(labels["com.docker.compose.version"]);
    if (!writer || typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) return null;
    version ??= run(["compose", "version", "--short"])
      .then((output) => normalize(output.trim()) ?? null)
      .catch(() => null);
    return writer === (await version) ? hash : null;
  };
}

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
  // Check and read the same open file, so a swap between the two cannot slip
  // another file or a link in.
  let text: string;
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new Error(`Unreadable compose file ${file}`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_COMPOSE_BYTES)
      throw new Error(`Unreadable compose file ${file}`);
    text = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  const parsed = loadYaml(text, { schema: JSON_SCHEMA }) as { services?: unknown } | undefined;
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
    if (container.configHash !== null && container.configHash !== hash)
      drift[serviceId] = "definition";
    else if (recordedImage !== undefined && container.imageId !== recordedImage)
      drift[serviceId] = "image";
    else if (container.configHash !== null) drift[serviceId] = "current";
  }
  return drift;
}

/**
 * Why a converge does not recreate a service now:
 * - `no-container`: enabled, without a container; an operator may have removed it, so it is not started.
 * - `stopped`: drifted, its container stopped; an operator may have stopped it, so it is not started.
 * - `paused`: drifted, its container paused; it is not recreated.
 * - `state-unknown`: drifted, its container's state is not known; it is not recreated.
 * - `not-running`: drifted, a protected service or data-manager whose container is
 *   restarting or created; it is replaced only from a running container.
 * - `unread`: its drift could not be read; it is not recreated.
 * - `coordinator`: data-manager while other services drift too; it coordinates the
 *   maintenance that recreates them, so a later converge recreates it alone.
 */
export type ConvergeNoteReason =
  | "no-container"
  | "stopped"
  | "paused"
  | "state-unknown"
  | "not-running"
  | "unread"
  | "coordinator";
export interface ConvergeNote {
  id: string;
  reason: ConvergeNoteReason;
}

/** What a converge does with each service, by its drift; every list is sorted by id. */
export interface ConvergeTargets {
  /** Drifted services it recreates. */
  converge: string[];
  /** data-manager, when a later converge recreates it (`coordinator`). */
  deferred: ConvergeNote[];
  /** Services it leaves alone, each with its reason. */
  leftAlone: ConvergeNote[];
}

/** One line for an operator saying what a converge did not do with a service and why. */
export function convergeNoteText(reason: ConvergeNoteReason): string {
  switch (reason) {
    case "no-container":
      return "not started, because it has no container";
    case "stopped":
      return "not started, because its container is stopped";
    case "paused":
      return "not recreated, because its container is paused";
    case "state-unknown":
      return "not recreated, because its container's state is not known";
    case "not-running":
      return "not recreated, because it is replaced only while its container runs";
    case "unread":
      return "not recreated, because its drift could not be read";
    case "coordinator":
      return "recreated by a later converge, once no other service drifts";
  }
}

/**
 * The services a converge recreates: those whose drift is `definition` or
 * `image` and whose container runs, or, except for protected services and
 * data-manager, restarts or was created without starting (a crash loop the
 * drifted configuration may cause). `serviceIds` are the services a reading
 * covers, one of them without an entry in `drift` being unread; `states` are
 * their containers' Docker states (`running`,
 * `restarting`, `created`, `stopped`, `paused`), any other state or none
 * counting as not known.
 */
export function convergeTargets(
  serviceIds: readonly string[],
  drift: Readonly<Record<string, ServiceDrift>>,
  states: Readonly<Record<string, string>>,
): ConvergeTargets {
  const coordinator: string = CORE_SERVICE_ID.dataManager;
  const isProtected = (id: string) =>
    (PROTECTED_CONFIGURATION_SERVICE_IDS as readonly string[]).includes(id);
  const ids = [...new Set([...serviceIds, ...Object.keys(drift)])].sort();
  const converge: string[] = [],
    leftAlone: ConvergeNote[] = [];
  for (const id of ids) {
    if (!Object.hasOwn(drift, id)) {
      leftAlone.push({ id, reason: "unread" });
      continue;
    }
    const value = drift[id];
    if (value === "missing") leftAlone.push({ id, reason: "no-container" });
    if (value !== "definition" && value !== "image") continue;
    const state = Object.hasOwn(states, id) ? states[id] : undefined;
    if (state === "running") converge.push(id);
    else if (state === "restarting" || state === "created")
      if (isProtected(id) || id === coordinator) leftAlone.push({ id, reason: "not-running" });
      else converge.push(id);
    else if (state === "stopped") leftAlone.push({ id, reason: "stopped" });
    else if (state === "paused") leftAlone.push({ id, reason: "paused" });
    else leftAlone.push({ id, reason: "state-unknown" });
  }
  const deferred: ConvergeNote[] =
    converge.includes(coordinator) && converge.length > 1
      ? [{ id: coordinator, reason: "coordinator" }]
      : [];
  return {
    converge: converge.filter((id) => !deferred.length || id !== coordinator),
    deferred,
    leftAlone,
  };
}
