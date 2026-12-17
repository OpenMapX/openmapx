import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseEnv } from "node:util";
import z from "zod/v4";
import { componentIdSchema } from "../component-id";
import { atomicWrite, durableUnlink } from "../release-files";
import { DEFAULT_SELECTED_SERVICE_IDS } from "./core-service-ids";
import { normalizeServiceIds, parseServiceIdList, SERVICE_SELECTION_ENV } from "./selection";

/**
 * The deployment has two pieces of state, shared by the CLI and the admin
 * panel alike: the selection an operator wants (`service-selection.json`,
 * overridden by `OPENMAPX_ENABLED_SERVICES`) and the configuration generation
 * that was applied (the `current` pointer). Every render reads the first and
 * writes the second; every stack command runs against the second.
 *
 * Both live in the operations agent's state directory, which only its user can
 * reach, so nothing in them is trusted because of `infra/docker`'s own modes.
 * The host CLI runs as that user and shares them. Paths are relative to
 * `infra/docker`.
 */
export const SERVICE_SELECTION_FILE = "service-selection.json";
export const CONFIGURATION_DIRECTORY = "state/ops-agent/configuration";
export const CURRENT_CONFIGURATION = `${CONFIGURATION_DIRECTORY}/current`;
export const CONFIGURATION_GENERATIONS = `${CONFIGURATION_DIRECTORY}/generations`;
export const GENERATED_COMPOSE_FILE = "docker-compose.generated.yml";
export const GENERATED_HARDLINK_PLAN_FILE = "docker-compose.generated.hardlinks.json";
export const CONFIGURATION_GENERATION_BASE_PREFIX = `${CONFIGURATION_DIRECTORY}/.base-`;

export function configurationGenerationBasePath(infraDir: string, revisionId: string): string {
  if (!/^cfg1_[A-Za-z0-9_-]{43}$/.test(revisionId))
    throw new Error("Unsafe generation Compose base");
  return join(infraDir, `${CONFIGURATION_GENERATION_BASE_PREFIX}${revisionId}`);
}
/**
 * A generation's Compose base: a link to the generation at the depth of
 * `current`, so the compose file's relative paths resolve as they do from
 * `current`, and its secrets stay the generation's own after `current` moves.
 */
export function readConfigurationGenerationBase(infraDir: string, revisionId: string): string {
  const base = configurationGenerationBasePath(infraDir, revisionId),
    stat = lstatSync(base);
  if (
    !stat.isSymbolicLink() ||
    stat.uid !== (process.geteuid?.() ?? 0) ||
    stat.nlink !== 1 ||
    readlinkSync(base) !== `generations/${revisionId}`
  )
    throw new Error("Unsafe generation Compose base");
  return base;
}

/**
 * The Compose project of the stack, written into the generated compose file.
 * It prefixes every container, network and named volume, so it is fixed
 * rather than derived from the directory the file lives in.
 */
export const STACK_PROJECT = "openmapx";

export interface StackPaths {
  infraDir: string;
  /** The applied generation's compose file. */
  composePath: string;
}

export function currentConfigurationFile(infraDir: string, name: string): string {
  return join(infraDir, CURRENT_CONFIGURATION, name);
}

/**
 * The `docker` arguments that address the stack. Compose reads `.env` from the
 * first file's directory, which for a generation is not `infra/docker`, so the
 * deployment environment is named explicitly.
 */
export function stackComposeArgs(
  paths: StackPaths,
  fileExists?: (path: string) => boolean,
): string[] {
  const envFile = join(paths.infraDir, ".env");
  const hasEnvFile = (fileExists ?? existsSync)(envFile);
  if (hasEnvFile) {
    assertDeploymentEnvironmentFile(envFile);
    const inherited = deploymentUserEnvironmentProblem(paths.infraDir);
    if (inherited) throw new Error(inherited);
  }
  // Compose records this path in container provenance. Pin the generation,
  // rather than the movable current symlink, so deselection retains cleanup authority.
  let composePath = paths.composePath;
  let projectArgs: string[] = [];
  let existing = false;
  try {
    composePath = realpathSync(composePath);
    existing = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (existing) {
    const infra = realpathSync(paths.infraDir);
    if (
      dirname(dirname(composePath)) === join(infra, CONFIGURATION_GENERATIONS) &&
      basename(composePath) === GENERATED_COMPOSE_FILE
    ) {
      const base = readConfigurationGenerationBase(infra, basename(dirname(composePath)));
      if (realpathSync(base) !== dirname(composePath))
        throw new Error("Unsafe generation Compose base");
      projectArgs = ["--project-name", STACK_PROJECT, "--project-directory", base];
    }
  }
  return [
    "compose",
    ...projectArgs,
    ...(hasEnvFile ? ["--env-file", envFile] : []),
    "-f",
    composePath,
  ];
}

/**
 * The project directory a plan compares compose files with, at the depth of
 * `current` and of every `.base-<revisionId>`, so the relative paths a
 * generation writes resolve the same as from a committed base. It need not
 * exist.
 */
export const PLAN_COMPOSE_PROJECT_DIRECTORY = `${CONFIGURATION_DIRECTORY}/.plan-base`;

/**
 * The `docker` arguments that hash `composeFile` for a plan: the stack's
 * project name, one fixed project directory derived from `infraDir` alone and
 * the deployment's `.env`. Two compose files with the same contents hash the
 * same wherever they are, so the current generation and a candidate rendered
 * elsewhere compare by their definitions only.
 */
export function planComposeArgs(infraDir: string, composeFile: string): string[] {
  return [
    "compose",
    "--project-name",
    STACK_PROJECT,
    "--project-directory",
    join(infraDir, PLAN_COMPOSE_PROJECT_DIRECTORY),
    "--env-file",
    join(infraDir, ".env"),
    "-f",
    composeFile,
  ];
}

const COMPOSE_ENVIRONMENT_NAMES = ["PATH", "HOME", "DOCKER_CONFIG", "DOCKER_HOST"] as const;

/**
 * The reduced environment passed to every Compose invocation: only the four
 * process variables Compose needs (`PATH`, `HOME`, `DOCKER_CONFIG`,
 * `DOCKER_HOST`) plus any explicit extra names allowed by a caller. Variable
 * interpolation then depends on `infra/docker/.env` alone.
 */
export function composeEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  extraNames: readonly string[] = [],
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const name of [...COMPOSE_ENVIRONMENT_NAMES, ...extraNames]) {
    const value = env[name];
    if (value !== undefined) result[name] = value;
  }
  return result;
}

const DEPLOYMENT_USER_ASSIGNMENT = /^\s*(?:export\s+)?(UID|GID)\s*=\s*(.*?)\s*$/;

function parseDeploymentId(name: "UID" | "GID", raw: string, source: string): number {
  const value = raw.replace(/^(["'])(.*)\1$/, "$2");
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error(`${name} in ${source} must be a numeric id, not "${raw}"`);
  }
  return Number(value);
}

/**
 * The deployment's user as `.env` assigns it, `UID` and `GID` (see
 * deployment-user.ts); commented lines don't count.
 */
export function readDeploymentUserAssignments(infraDir: string): {
  uid?: number;
  gid?: number;
} {
  const path = join(infraDir, ".env");
  const bytes = readOwnedStateFile(path, 1024 * 1024);
  if (bytes === null) return {};
  const found: { uid?: number; gid?: number } = {};
  for (const line of bytes.toString("utf8").split(/\r?\n/)) {
    const [, name, raw] = DEPLOYMENT_USER_ASSIGNMENT.exec(line) ?? [];
    if ((name !== "UID" && name !== "GID") || raw === undefined) continue;
    const id = parseDeploymentId(name, raw, path);
    if (name === "UID") found.uid = id;
    else found.gid = id;
  }
  return found;
}

/**
 * One setting as `.env` assigns it, the last assignment winning as in
 * Compose; commented lines don't count and matching outer quotes are dropped.
 * A fallback applies only if the file is absent. An existing file without
 * the setting always gives undefined. Read at render time, so
 * a setting the renderer writes literally into more than one service follows
 * the file, never an environment some process inherited earlier.
 */
export function readDeploymentSetting(
  infraDir: string,
  name: string,
  whenFileAbsent?: string,
): string | undefined {
  const bytes = readOwnedStateFile(join(infraDir, ".env"), 1024 * 1024);
  if (bytes === null) return whenFileAbsent;
  return parseEnv(bytes.toString("utf8"))[name];
}

/**
 * Compose takes a variable from its own environment over `--env-file`, so a
 * UID or GID this process inherited would replace `.env`'s for every stack
 * container. `.env` is the deployment's: an inherited value that differs is
 * refused, with the fix.
 */
export function deploymentUserEnvironmentProblem(
  infraDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const assigned = readDeploymentUserAssignments(infraDir);
  for (const [name, value] of [
    ["UID", assigned.uid],
    ["GID", assigned.gid],
  ] as const) {
    const inherited = env[name]?.trim();
    if (value === undefined || !inherited || inherited === String(value)) continue;
    return `${name}=${inherited} in this process's environment differs from ${name}=${value} in infra/docker/.env, and Compose would run the stack's containers with the environment's: unset ${name} in the environment, or set it in infra/docker/.env`;
  }
  return null;
}

/**
 * `infra/docker/.env` holds the deployment's credentials and settings, and
 * Compose interpolates it into every service. Like a file under `secrets/`, it
 * must be a regular file owned by the operator's user, with one link and no
 * group or other write. Anything else is refused, never repaired: the
 * operator decides what it holds. Git never writes it.
 */
export function deploymentEnvironmentFileProblem(path: string): string | null {
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const owner = process.geteuid?.();
  const problems: string[] = [];
  if (!stats.isFile() || stats.isSymbolicLink()) problems.push("is not a regular file");
  if (owner !== undefined && stats.uid !== owner) {
    problems.push(`is owned by uid ${stats.uid}, not ${owner}`);
  }
  if (stats.nlink !== 1) problems.push("has more than one link");
  if ((stats.mode & 0o022) !== 0) {
    problems.push(`is writable by its group or others (mode 0${(stats.mode & 0o777).toString(8)})`);
  }
  if (problems.length === 0) return null;
  return `${path} ${problems.join(", ")}. It must be a regular file owned by the deployment's user with no group or other write; fix it with: chown $(id -u) ${path} && chmod 600 ${path}`;
}

export function assertDeploymentEnvironmentFile(path: string): void {
  const problem = deploymentEnvironmentFileProblem(path);
  if (problem) throw new Error(problem);
}

export type DesiredSelectionSource = "env" | "file" | "default";

export interface DesiredSelection {
  source: DesiredSelectionSource;
  roots: string[];
}

export function serviceSelectionPath(infraDir: string): string {
  return join(infraDir, "state", "ops-agent", SERVICE_SELECTION_FILE);
}

/**
 * A file of the agent's state, as only its user writes them: a regular file of
 * at most `maxBytes`, owned by the current user, one link, no group or other
 * write. Opened without following a symbolic link. Null when it is missing.
 */
export function readOwnedStateFile(
  path: string,
  maxBytes: number,
  requiresPrivateMode?: (contents: Buffer) => boolean,
): Buffer | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`${path} must be a regular file, not a symbolic link`);
  }
  try {
    const stats = fstatSync(fd);
    const owner = process.geteuid?.();
    if (
      !stats.isFile() ||
      stats.nlink !== 1 ||
      (owner !== undefined && stats.uid !== owner) ||
      (stats.mode & 0o022) !== 0 ||
      stats.size > maxBytes
    ) {
      throw new Error(
        `${path} must be a regular file owned by uid ${owner}, with one link and no group or other write (chmod 600)`,
      );
    }
    const contents = readFileSync(fd);
    if ((stats.mode & 0o077) !== 0 && requiresPrivateMode?.(contents))
      throw new Error(
        `${path} contains service credentials. Restrict access with chmod 600 ${path}`,
      );
    return contents;
  } finally {
    closeSync(fd);
  }
}

/** The roots in `service-selection.json`, or null when there is no file. */
export function readServiceSelectionFile(infraDir: string): string[] | null {
  const path = serviceSelectionPath(infraDir);
  const bytes = readOwnedStateFile(path, 64 * 1024);
  if (bytes === null) return null;
  const raw = JSON.parse(bytes.toString("utf-8")) as { selected?: unknown };
  if (!Array.isArray(raw.selected) || raw.selected.some((id) => typeof id !== "string")) {
    throw new Error(`Malformed service selection file at ${path}: expected "selected" array`);
  }
  return normalizeServiceIds(raw.selected as string[]);
}

/**
 * The selection a render applies: the operator's `OPENMAPX_ENABLED_SERVICES`,
 * else `service-selection.json`, else the defaults.
 */
export function readDesiredSelection(
  infraDir: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): DesiredSelection {
  const fromEnv = parseServiceIdList(env[SERVICE_SELECTION_ENV]);
  if (fromEnv) return { source: "env", roots: fromEnv };
  const fromFile = readServiceSelectionFile(infraDir);
  if (fromFile) return { source: "file", roots: fromFile };
  return { source: "default", roots: [...DEFAULT_SELECTED_SERVICE_IDS] };
}

/**
 * The config schema of every integration in the checkout, by id: the same
 * set the ops-agent reads, so both renders pass the same integration settings
 * through to the API.
 */
export function loadIntegrationSchemas(rootDir: string): Map<string, Record<string, unknown>> {
  const found = new Map<string, Record<string, unknown>>();
  const installed = join(rootDir, "infra", "docker", "state", "ops-agent", "custom-integrations");
  for (const base of [join(rootDir, "integrations"), installed]) {
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (entry.name.startsWith("_") || !entry.isDirectory()) continue;
      const path = join(base, entry.name, "manifest.json");
      if (!existsSync(path)) continue;
      const manifest = JSON.parse(readFileSync(path, "utf-8")) as {
        id?: unknown;
        configSchema?: unknown;
      };
      if (manifest.id !== entry.name) continue;
      const schema = manifest.configSchema ?? {};
      if (schema && typeof schema === "object" && !Array.isArray(schema)) {
        found.set(entry.name, schema as Record<string, unknown>);
      }
    }
  }
  return new Map([...found].sort(([a], [b]) => a.localeCompare(b)));
}

// This directory alone is mounted by the API. Invalidate before changing
// either authority. An interrupted write leaves the view unavailable until
// the next publish, even if it reapplies the same generation.
const selectionView = (infraDir: string, name: "desired" | "applied") =>
  join(infraDir, "state/api/selection", `${name}.json`);

const revisionId = z.string().regex(/^cfg1_[A-Za-z0-9_-]{43}$/);
const ids = z.array(componentIdSchema).max(256);
const appliedSchema = z.strictObject({
  revisionId,
  enabledServiceIds: ids,
  osmQueryEngines: z
    .array(
      z.strictObject({
        serviceId: componentIdSchema,
        port: z.number().int().min(1).max(65535),
      }),
    )
    .max(256),
});
const desiredSchema = z.strictObject({
  revisionId,
  source: z.enum(["env", "file", "default"]),
  roots: ids,
});

function readSelectionFile(infraDir: string, name: "desired" | "applied") {
  const bytes = readOwnedStateFile(selectionView(infraDir, name), 128 * 1024);
  if (!bytes) throw new Error("Service selection unavailable");
  return JSON.parse(bytes.toString("utf8")) as unknown;
}

export function readServiceSelectionView(infraDir: string) {
  try {
    const desired = desiredSchema.parse(readSelectionFile(infraDir, "desired"));
    const applied = appliedSchema.parse(readSelectionFile(infraDir, "applied"));
    if (
      desired.revisionId === applied.revisionId &&
      applied.osmQueryEngines.every((engine) =>
        applied.enabledServiceIds.includes(engine.serviceId),
      )
    ) {
      return { applied, desired: { roots: desired.roots, source: desired.source } };
    }
  } catch {
    // Don't report paths or untrusted contents to callers.
  }
  throw new Error("Service selection unavailable");
}

export function invalidateAppliedSelection(infraDir: string) {
  durableUnlink(selectionView(infraDir, "applied"));
}

export function publishAppliedSelection(
  infraDir: string,
  applied: z.infer<typeof appliedSchema>,
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  const path = selectionView(infraDir, "applied");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  publishDesiredSelection(infraDir, env, applied.revisionId);
  atomicWrite(path, JSON.stringify(appliedSchema.parse(applied)));
}

function publishDesiredSelection(
  infraDir: string,
  env: Readonly<Record<string, string | undefined>>,
  revision?: string,
) {
  // Before the first render there is no applied selection to pair it with.
  if (!revision && !existsSync(selectionView(infraDir, "applied"))) return;
  const revisionId =
    revision ?? appliedSchema.parse(readSelectionFile(infraDir, "applied")).revisionId;
  const desired = readDesiredSelection(infraDir, env);
  atomicWrite(
    selectionView(infraDir, "desired"),
    JSON.stringify(desiredSchema.parse({ revisionId, ...desired })),
  );
}

/** Removes the operator's selection file, so the default selection applies again. */
export function removeServiceSelectionFile(infraDir: string): void {
  durableUnlink(selectionView(infraDir, "desired"));
  durableUnlink(serviceSelectionPath(infraDir));
  publishDesiredSelection(infraDir, process.env);
}

/** Replace `service-selection.json` atomically, with `mode` whatever the umask. */
export function writeServiceSelectionFile(
  infraDir: string,
  roots: Iterable<string>,
  mode = 0o600,
): void {
  const path = serviceSelectionPath(infraDir);
  mkdirSync(join(infraDir, "state", "ops-agent"), { recursive: true, mode: 0o700 });
  durableUnlink(selectionView(infraDir, "desired"));
  atomicWrite(path, `${JSON.stringify({ selected: normalizeServiceIds(roots) }, null, 2)}\n`, mode);
  publishDesiredSelection(infraDir, process.env);
}
