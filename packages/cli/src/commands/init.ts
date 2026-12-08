import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { services as coreServices } from "@openmapx/core/server";
import type { Command } from "commander";
import { log } from "../lib/output";
import { resolveInvocationPath } from "../lib/paths";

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

/** `.env` of a new instance: the example with the instance directory and its owner. */
export function instanceEnvironment(
  example: string,
  instance: string,
  owner: { uid: number; gid: number },
): string {
  let text = replaceLine(example, "OPENMAPX_HOST_DIR=", `OPENMAPX_HOST_DIR=${instance}`);
  text = replaceLine(text, "# UID=", `UID=${owner.uid}`);
  return replaceLine(text, "# GID=", `GID=${owner.gid}`);
}

export interface InitOptions {
  /** Whether to write `.env`; false for a host being rebuilt from a backup. */
  env: boolean;
  /** The owner of the instance directory, the deployment's user. */
  owner?: (infraDir: string) => { uid: number; gid: number };
}

/**
 * Creates the layout of an instance in the existing directory `instance` and,
 * with `env`, its `.env`. Refuses an existing `.env`, a directory root owns
 * and a run as another user than its owner, before writing anything. Renders
 * nothing.
 */
export function initInstance(instance: string, options: InitOptions): { envFile: string | null } {
  if (!existsSync(instance) || !statSync(instance).isDirectory())
    throw new Error(
      `The directory ${instance} does not exist. Create it as the account that runs OpenMapX, then run openmapx init again.`,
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
  const example = options.env
    ? instanceEnvironment(embeddedEnvironmentExample(), instance, owner)
    : null;

  for (const [name, mode] of LAYOUT) {
    const directory = join(infraDir, name);
    mkdirSync(directory, { recursive: true });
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

export function registerInitCommand(program: Command): void {
  program
    .command("init <dir>")
    .description("Create an instance directory: the layout below infra/docker and its .env")
    .option("--no-env", "Create the layout without .env, for a host being rebuilt from a backup")
    .action((dir: string, options: { env: boolean }) => {
      try {
        const instance = resolveInvocationPath(dir);
        const { envFile } = initInstance(instance, { env: options.env });
        log.ok(`Created the instance layout in ${join(instance, "infra", "docker")}`);
        if (envFile !== null)
          log.dim(
            `Fill in the required values in ${envFile}, such as POSTGRES_PASSWORD and BETTER_AUTH_SECRET, before the first render.`,
          );
      } catch (error) {
        log.err((error as Error).message);
        process.exitCode = 1;
      }
    });
}
