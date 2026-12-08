/**
 * Launcher interface version 1: the host's `openmapx` script runs this CLI in
 * an ops-agent image and tells it so through `OPENMAPX_LAUNCHER_*`. From those
 * variables the CLI rebuilds the script's own `docker run` and re-runs itself,
 * with the same user, mounts and arguments, in another verified image. The
 * arguments, the variables and the rule that a run naming its release never
 * re-executes again are part of the interface; later releases keep them.
 */
import { statSync } from "node:fs";
import { constants } from "node:os";
import { isAbsolute } from "node:path";
import type { ReleaseUpdateRecord } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { execa } from "execa";
import { cliProcessOptions } from "./execution-deadline";
import { readInfraEnv } from "./infra-env";
import { releaseResolutionDocker } from "./release";

export const LAUNCHER_INTERFACE_VERSIONS = [1] as const;

export interface LauncherContext {
  version: 1;
  /** The image the launcher ran, `<repository>@sha256:<64 hex>`. */
  image: string;
  /** `sha256:<canonical manifest digest>` of the release the run is for, or null for the current generation's. */
  release: string | null;
  rootDir: string;
  cwd: string;
  /** `<uid>:<gid>`, as the launcher passed `--user`. */
  user: string;
  dockerGid: number;
  tty: boolean;
}

const DOCKER_SOCKET = "/var/run/docker.sock";
const IMAGE_PATTERN = /^[^\s@]+@sha256:[a-f0-9]{64}$/;
const RELEASE_PATTERN = /^sha256:[a-f0-9]{64}$/;

/** Whether `reference` names an image by its digest, `<repository>@sha256:<64 hex>`. */
export function isDigestImage(reference: string): boolean {
  return IMAGE_PATTERN.test(reference);
}

/**
 * Refuses a launcher whose interface version this CLI does not speak, naming
 * the command that installs this release's launcher. Outside a launcher it
 * accepts.
 */
export function assertSupportedLauncherVersion(env: NodeJS.ProcessEnv = process.env): void {
  const version = env.OPENMAPX_LAUNCHER_VERSION;
  if (version === undefined || LAUNCHER_INTERFACE_VERSIONS.map(String).includes(version)) return;
  throw new Error(
    `This launcher speaks interface ${version}, which this release does not support. Run: openmapx launcher install <path of your launcher>`,
  );
}

/** How this process runs inside the launcher's container. */
export interface LauncherHost {
  user: string;
  dockerGid: number;
  tty: boolean;
}

function currentHost(): LauncherHost {
  let dockerGid: number;
  try {
    dockerGid = statSync(DOCKER_SOCKET).gid;
  } catch {
    throw new Error(
      `The launcher mounts the Docker socket at ${DOCKER_SOCKET}, which this container lacks.`,
    );
  }
  return {
    user: `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
    dockerGid,
    tty: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  };
}

/** A path the launcher can bind-mount at itself. */
function mountablePath(name: string, value: string | undefined): string {
  if (!value || !isAbsolute(value) || /[:,\0\r\n]/.test(value))
    throw new Error(`The launcher passed an unusable ${name}: ${JSON.stringify(value ?? "")}.`);
  return value;
}

/** The launcher this CLI runs under, or null when it runs outside one. */
export function launcherContext(
  env: NodeJS.ProcessEnv = process.env,
  host?: LauncherHost,
): LauncherContext | null {
  const version = env.OPENMAPX_LAUNCHER_VERSION;
  if (version === undefined) return null;
  assertSupportedLauncherVersion(env);
  const image = env.OPENMAPX_LAUNCHER_IMAGE;
  if (!image || !IMAGE_PATTERN.test(image))
    throw new Error("OPENMAPX_LAUNCHER_IMAGE must be <repository>@sha256:<64 hex>.");
  const release = env.OPENMAPX_LAUNCHER_RELEASE || null;
  if (release !== null && !RELEASE_PATTERN.test(release))
    throw new Error("OPENMAPX_LAUNCHER_RELEASE must be sha256:<64 hex>.");
  const rootDir = mountablePath("OPENMAPX_ROOT_DIR", env.OPENMAPX_ROOT_DIR);
  const cwd = mountablePath("INIT_CWD", env.INIT_CWD ?? process.cwd());
  const { user, dockerGid, tty } = host ?? currentHost();
  return { version: 1, image, release, rootDir, cwd, user, dockerGid, tty };
}

/**
 * The launcher script's `docker run` arguments for `image`, with `--pull=never`
 * directly after `run`: the image is pulled and verified before. The working
 * directory is mounted only when it is neither the instance directory nor
 * inside it.
 */
export function launcherRunArgs(
  context: LauncherContext,
  input: { image: string; release: string | null; argv: readonly string[] },
): string[] {
  if (!IMAGE_PATTERN.test(input.image))
    throw new Error(`A re-executed image must be named by its digest: ${input.image}`);
  if (input.release !== null && !RELEASE_PATTERN.test(input.release))
    throw new Error(`A re-executed release must be sha256:<64 hex>: ${input.release}`);
  const rootDir = mountablePath("instance directory", context.rootDir);
  const cwd = mountablePath("working directory", context.cwd);
  const insideInstance = cwd === rootDir || cwd.startsWith(`${rootDir.replace(/\/+$/, "")}/`);
  return [
    "run",
    "--pull=never",
    "--rm",
    "-i",
    ...(context.tty ? ["-t"] : []),
    "--network",
    "host",
    "--user",
    context.user,
    "--group-add",
    String(context.dockerGid),
    "-v",
    `${DOCKER_SOCKET}:${DOCKER_SOCKET}`,
    "-v",
    `${rootDir}:${rootDir}`,
    ...(insideInstance ? [] : ["-v", `${cwd}:${cwd}`]),
    "-w",
    cwd,
    "-e",
    `OPENMAPX_ROOT_DIR=${rootDir}`,
    "-e",
    `OPENMAPX_LAUNCHER_VERSION=${context.version}`,
    "-e",
    `OPENMAPX_LAUNCHER_IMAGE=${input.image}`,
    "-e",
    `INIT_CWD=${cwd}`,
    ...(input.release ? ["-e", `OPENMAPX_LAUNCHER_RELEASE=${input.release}`] : []),
    "--entrypoint",
    "/sbin/tini",
    input.image,
    "--",
    "node",
    "dist/cli.mjs",
    ...input.argv,
  ];
}

/** Runs this CLI again in `image`, in the foreground, and returns its exit code. */
export async function reexecInImage(input: {
  image: string;
  release?: string | null;
  argv: readonly string[];
}): Promise<number> {
  const context = launcherContext();
  if (!context) throw new Error("Re-execution needs the openmapx launcher.");
  const args = launcherRunArgs(context, {
    image: input.image,
    release: input.release ?? null,
    argv: input.argv,
  });
  const result = await execa("docker", args, {
    ...cliProcessOptions(),
    stdio: "inherit",
    reject: false,
  });
  // A run killed by a signal reports 128 plus the signal's number, as a shell does.
  if (result.signal) return 128 + (constants.signals[result.signal] ?? 0);
  return result.exitCode ?? 1;
}

/** Pulls a release image by its digest; Docker verifies the content against it. */
export async function pullReleaseImage(reference: string): Promise<void> {
  const result = await execa("docker", ["pull", reference], {
    ...cliProcessOptions(),
    reject: false,
  });
  if (result.exitCode !== 0)
    throw new Error(
      `docker pull ${reference} failed (exit ${result.exitCode}): ${String(result.stderr ?? "").trim()}`,
    );
}

/** The release `selector` names in the configured manifest repository, read from `.env`. */
export async function resolveConfiguredRelease(
  selector: string,
): Promise<services.ResolvedReleaseManifest> {
  return services.resolveReleaseManifest(selector, {
    repository: readInfraEnv()[services.RELEASE_REPOSITORY_ENV],
    docker: releaseResolutionDocker(),
  });
}

/**
 * Re-runs this CLI in the ops-agent image of the release `selector` names
 * (by registry digest for an update), with that release named in
 * `OPENMAPX_LAUNCHER_RELEASE`. A manifest whose canonical digest is not
 * `manifestDigest` is refused before anything is pulled.
 */
export async function reexecInRelease(
  selector: string,
  argv: readonly string[],
  options: {
    manifestDigest?: string;
    resolve?: (selector: string) => Promise<services.ResolvedReleaseManifest>;
    pull?: (reference: string) => Promise<void>;
    run?: typeof reexecInImage;
  } = {},
): Promise<number> {
  const resolved = await (options.resolve ?? resolveConfiguredRelease)(selector);
  if (options.manifestDigest !== undefined && resolved.manifestDigest !== options.manifestDigest)
    throw new Error(
      `The release manifest of ${selector} has the canonical digest ${resolved.manifestDigest}, not ${options.manifestDigest}; nothing was re-executed.`,
    );
  const image = resolved.manifest.images["ops-agent"];
  if (!isDigestImage(image))
    throw new Error(`The release's ops-agent image is not named by its digest: ${image}`);
  await (options.pull ?? pullReleaseImage)(image);
  return (options.run ?? reexecInImage)({ image, release: resolved.manifestDigest, argv });
}

/**
 * Whether the launcher already runs the code of the update's candidate: it
 * names the candidate's release, or its image is the candidate's helper image.
 */
export async function runningRelease(
  update: Pick<ReleaseUpdateRecord, "to">,
  context: LauncherContext,
  imageIdOf: (reference: string) => Promise<string>,
): Promise<boolean> {
  if (context.release !== null && context.release === update.to.manifestDigest) return true;
  return (await imageIdOf(context.image)) === update.to.helperImageId;
}
