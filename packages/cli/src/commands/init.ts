import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { services as coreServices } from "@openmapx/core/server";
import type { Command } from "commander";
import { log } from "../lib/output";
import { invocationPath, reachableUnderLauncher } from "../lib/paths";

/** The directories below `infra/docker` an instance keeps, with the modes of the private ones. */
const LAYOUT: ReadonlyArray<readonly [name: string, mode: number | null]> = [
  ["state", 0o700],
  ["data", null],
  ["secrets", 0o700],
  ["backups", null],
  ["overrides", null],
  ["catalog-pins", null],
];

/** The `.env.example` this CLI ships with: the bundle embeds a copy, a checkout reads its own. */
function embeddedEnvironmentExample(): string {
  return readFileSync(new URL("../../../../infra/docker/.env.example", import.meta.url), "utf8");
}

/** Replaces the single line `from` of `text` with `to`. */
function replaceLine(text: string, from: string, to: string): string {
  const lines = text.split("\n");
  const at = lines.indexOf(from);
  if (at < 0 || lines.indexOf(from, at + 1) >= 0)
    throw new Error(`The embedded .env.example has no single line ${from}.`);
  lines[at] = to;
  return lines.join("\n");
}

/** `.env` of a new instance: the example with the instance directory, its owner and the Docker socket's group. */
export function instanceEnvironment(
  example: string,
  instance: string,
  owner: { uid: number; gid: number },
  dockerGid: number,
): string {
  let text = replaceLine(example, "OPENMAPX_HOST_DIR=", `OPENMAPX_HOST_DIR=${instance}`);
  text = replaceLine(text, "# UID=", `UID=${owner.uid}`);
  text = replaceLine(text, "# GID=", `GID=${owner.gid}`);
  return replaceLine(text, "DOCKER_GID=999", `DOCKER_GID=${dockerGid}`);
}

/**
 * The first character of `instance` that `.env` cannot hold unquoted, or
 * Docker cannot mount, described for a message; null when there is none.
 */
export function unsafeInstanceCharacter(instance: string): string | null {
  for (const character of instance) {
    if (/\s/.test(character) || /[\p{Cc}]/u.test(character))
      return `the character ${JSON.stringify(character)}`;
    if ("#$\"'`\\:,".includes(character)) return `the character ${character}`;
  }
  return null;
}

/**
 * The instance directory `openmapx init <dir>` names, by its real path. Under
 * the launcher it is the instance the launcher runs in, which the launcher
 * canonicalized from the same argument; an argument the container holds must
 * resolve to it. Outside the launcher it is the argument's real path.
 */
export function initDirectory(dir: string, env: NodeJS.ProcessEnv = process.env): string {
  const resolved = invocationPath(dir, env);
  const real = () => {
    try {
      return realpathSync(resolved);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        throw new Error(
          `The directory ${resolved} does not exist. Create it as the account that runs OpenMapX, then run openmapx init again.`,
        );
      throw error;
    }
  };
  if (env.OPENMAPX_LAUNCHER_VERSION === undefined) return real();
  const instance = env.OPENMAPX_ROOT_DIR;
  if (instance === undefined || !isAbsolute(instance))
    throw new Error("The launcher passed no absolute OPENMAPX_ROOT_DIR.");
  if (!reachableUnderLauncher(resolved, env)) return instance;
  const named = real();
  if (named !== instance)
    throw new Error(
      `openmapx init names ${named}, but the launcher runs in ${instance}. Name the instance directory by its real path.`,
    );
  return instance;
}

export interface InitOptions {
  /** Whether to write `.env`; false for a host being rebuilt from a backup. */
  env: boolean;
  /** The owner of the instance directory, the deployment's user. */
  owner?: (infraDir: string) => { uid: number; gid: number };
  /** The group id of the Docker socket the launcher mounts; throws when it cannot be read. */
  dockerGid?: () => number;
}

const DOCKER_SOCKET = "/var/run/docker.sock";

function socketGroup(): number {
  return statSync(DOCKER_SOCKET).gid;
}

/**
 * Creates the layout of an instance in the existing directory `instance` and,
 * with `env`, its `.env`. Refuses a path `.env` cannot hold, an existing
 * `.env`, a directory root owns, a run as another user than its owner and,
 * for `.env`, a Docker socket whose group cannot be read, before writing
 * anything. Renders nothing.
 */
export function initInstance(instance: string, options: InitOptions): { envFile: string | null } {
  if (!existsSync(instance) || !statSync(instance).isDirectory())
    throw new Error(
      `The directory ${instance} does not exist. Create it as the account that runs OpenMapX, then run openmapx init again.`,
    );
  const unsafe = unsafeInstanceCharacter(instance);
  if (unsafe !== null)
    throw new Error(
      `The instance directory ${JSON.stringify(instance)} contains ${unsafe}, which infra/docker/.env cannot hold. Choose a directory without whitespace, control characters or any of # $ " ' \` \\ : ,.`,
    );
  const infraDir = join(instance, "infra", "docker");
  const envFile = join(infraDir, ".env");
  if (options.env && lstatExists(envFile))
    throw new Error(
      `${envFile} already exists. Keep it with openmapx init ${instance} --no-env, or move it away first.`,
    );
  const owner = (options.owner ?? coreServices.checkoutOwner)(infraDir);
  if (owner.uid === 0)
    throw new Error(
      `${instance} is owned by root, and the stack's containers would run as root. Give it to the account that runs OpenMapX (chown <user>:<group> ${instance}) and run openmapx init again.`,
    );
  const euid = process.geteuid?.();
  if (euid !== undefined && euid !== owner.uid)
    throw new Error(
      `${instance} belongs to uid ${owner.uid}, and the files openmapx init writes must too. Run openmapx init as uid ${owner.uid}.`,
    );
  let example: string | null = null;
  if (options.env) {
    let dockerGid: number;
    try {
      dockerGid = (options.dockerGid ?? socketGroup)();
    } catch (error) {
      throw new Error(
        `The group of the Docker socket ${DOCKER_SOCKET} cannot be read (${(error as Error).message}), so infra/docker/.env would lack DOCKER_GID. Run openmapx init where Docker runs, or create infra/docker/.env by hand from .env.example with DOCKER_GID set to the socket's group (Linux: stat -c %g ${DOCKER_SOCKET}, macOS: stat -f %g ${DOCKER_SOCKET}) and run openmapx init ${instance} --no-env.`,
      );
    }
    example = instanceEnvironment(embeddedEnvironmentExample(), instance, owner, dockerGid);
  }

  for (const [name, mode] of LAYOUT) {
    const directory = join(infraDir, name);
    // Recovery requires owner-only writes, even on hosts with umask 002.
    mkdirSync(directory, { recursive: true, mode: 0o755 });
    if (mode !== null) chmodSync(directory, mode);
  }
  if (example === null) return { envFile: null };
  // Created exclusively: a .env that appeared meanwhile is never replaced.
  const descriptor = openSync(envFile, "wx", 0o600);
  try {
    writeSync(descriptor, example);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  chmodSync(envFile, 0o600);
  return { envFile };
}

function lstatExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function registerInitCommand(
  program: Command,
  defaults: Pick<InitOptions, "dockerGid"> = {},
): void {
  program
    .command("init <dir>")
    .description("Create an instance directory: the layout below infra/docker and its .env")
    .option("--no-env", "Create the layout without .env, for a host being rebuilt from a backup")
    .action((dir: string, options: { env: boolean }) => {
      try {
        const instance = initDirectory(dir);
        const { envFile } = initInstance(instance, { ...defaults, env: options.env });
        log.ok(`Created the instance layout in ${join(instance, "infra", "docker")}`);
        if (envFile !== null)
          log.dim(
            `Fill in POSTGRES_PASSWORD and BETTER_AUTH_SECRET in ${envFile} and check DOCKER_GID before the first render.`,
          );
      } catch (error) {
        log.err((error as Error).message);
        process.exitCode = 1;
      }
    });
}
