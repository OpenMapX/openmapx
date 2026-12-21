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
import { availableBytes } from "../lib/openfreemap-download";
import { log } from "../lib/output";
import { invocationPath, reachableUnderLauncher } from "../lib/paths";
import { tachyonCatalog } from "../lib/tachyon-registry";

/** The directories below `infra/docker` an instance keeps, with the modes of the private ones. */
const LAYOUT: ReadonlyArray<readonly [name: string, mode: number | null]> = [
  ["state", 0o700],
  ["state/host", 0o700],
  ["state/api", 0o700],
  ["state/api/erasure", 0o700],
  ["state/api/runtime", 0o700],
  ["data", null],
  ["data/imagery", null],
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
  text = replaceLine(text, "# GID=", `GID=${owner.gid}`);
  return text;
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
  map?: "openfreemap" | "local";
  search?: string;
  routing?: string;
  /** The owner of the instance directory, the deployment's user. */
  owner?: (infraDir: string) => { uid: number; gid: number };
}

/**
 * Creates the layout of an instance in the existing directory `instance` and,
 * with `env`, its `.env`. Refuses a path `.env` cannot hold, an existing
 * `.env`, a directory root owns, a run as another user than its owner before writing anything. Renders nothing.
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
    example = instanceEnvironment(embeddedEnvironmentExample(), instance, owner);
    if (options.map === "openfreemap")
      example += "\nBASEMAP_PROVIDER=openfreemap\nBASEMAP_ONLINE_APPROVED=true\n";
    if (options.map === "local") example += "\nDATA_USE_LOCAL_QUERIES_ONLY=true\n";
  }

  for (const [name, mode] of LAYOUT) {
    const directory = join(infraDir, name);
    // Recovery requires owner-only writes, even on hosts with umask 002.
    mkdirSync(directory, { recursive: true, mode: 0o755 });
    if (mode !== null) {
      if (!lstatSync(directory).isDirectory()) throw new Error(`${directory} is not a directory`);
      chmodSync(directory, mode);
    }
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

// Only prepare choices on an empty instance. Imports and service activation
// stay with the ordinary host commands and their concurrency/rollback checks.
async function setupPreview(instance: string, options: InitOptions) {
  const search = options.search?.toLowerCase() ?? "later";
  const routing = options.routing ?? "later";
  if (!options.env && (options.search || options.routing))
    throw Error("Setup choices require a new .env");
  if (!["later", "hosted", "local"].includes(routing))
    throw Error("Choose --routing local, hosted or later");
  if (options.map === "local" && [search, routing].includes("hosted"))
    throw Error("Local queries blocks hosted search and routing");
  if (lstatExists(join(instance, "infra", "docker", ".env")))
    throw Error("Setup choices require an empty instance. Existing .env left unchanged.");
  const steps: string[] = [];
  if (options.map === "openfreemap")
    log.info("Online vectors and fonts send visitor IP and map area to OpenFreeMap.");
  if (search === "hosted")
    steps.push(
      "Search is off until you approve a paid overpass.ch geocoding account in Admin → Photon Geocoding, set Hosted Photon search to primary and select Photon Geocoding in Geocoding. Search text and location bias go to overpass.ch.",
    );
  else if (search !== "later") {
    if (!/^[a-z]{2}$/.test(search))
      throw Error("Choose --search with one two-letter country code, hosted or later");
    const indexes = await tachyonCatalog([search, "world"]);
    const bytes = indexes.reduce((sum, index) => sum + index.bytes, 0);
    const reserve = 5 * 1024 ** 3;
    const mib = (n: number) => Math.ceil(n / 1024 ** 2);
    log.info(
      `Tachyon addresses in ${search.toUpperCase()} and towns worldwide. Download ${mib(bytes)} MiB. Initial space including reserve ${mib(bytes + reserve)} MiB. Allow ${mib(3 * bytes + reserve)} MiB for staged updates with rollback.`,
    );
    if (availableBytes(instance) < bytes + reserve)
      throw Error("Not enough space for Tachyon plus the 5 GiB reserve");
    steps.push(`Search is pending. Fetch the reviewed indexes from GitHub Container Registry after setup:
openmapx data tachyon download ${search} world
openmapx services enable tachyon
openmapx services start tachyon
openmapx data tachyon status`);
  } else steps.push("Search deferred. No index or account selected.");
  if (routing === "hosted")
    steps.push(
      "Routing is off until you approve a dedicated paid overpass.ch routing account in Admin → Valhalla and choose primary. Route waypoints go to overpass.ch.",
    );
  else if (routing === "local")
    steps.push(
      "Local routing is pending. Review allowed regions, choose an extract and build a regional Valhalla graph before enabling directions.",
    );
  else steps.push("Routing deferred. No graph or account selected.");
  return steps;
}

export function registerInitCommand(program: Command): void {
  program
    .command("init <dir>")
    .description("Create an instance directory: the layout below infra/docker and its .env")
    .option("--no-env", "Create the layout without .env, for a host being rebuilt from a backup")
    .option(
      "--map <choice>",
      "openfreemap sends visitor IP and viewed area to OpenFreeMap for vectors and fonts, local blocks third-party queries. Omit to choose later in Admin.",
    )
    .option(
      "--search <choice>",
      "Plan Tachyon country and world towns (two-letter code, reads registry metadata from ghcr.io), hosted account or later",
    )
    .option("--routing <choice>", "Plan regional routing (local), a hosted account or later")
    .action(async (dir: string, options: InitOptions) => {
      try {
        const instance = initDirectory(dir);
        if (
          options.map !== undefined &&
          (!options.env || !["openfreemap", "local"].includes(options.map))
        )
          throw new Error("Choose --map openfreemap or --map local when creating a new .env");
        const steps =
          options.map || options.search || options.routing
            ? await setupPreview(instance, options)
            : [];
        const { envFile } = initInstance(instance, { env: options.env, map: options.map });
        log.ok(`Created the instance layout in ${join(instance, "infra", "docker")}`);
        for (const step of steps) log.info(step);
        if (envFile !== null)
          log.dim(
            `Fill in POSTGRES_PASSWORD and BETTER_AUTH_SECRET in ${envFile} before the first render.`,
          );
      } catch (error) {
        log.err((error as Error).message);
        process.exitCode = 1;
      }
    });
}
