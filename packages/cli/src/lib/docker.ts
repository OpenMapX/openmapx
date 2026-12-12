import { constants } from "node:os";
import { services as coreServices } from "@openmapx/core/server";
import { execa } from "execa";
import { cliProcessOptions } from "./execution-deadline";
import { imagePullEnvironmentFor, imagePullRunner } from "./image-acquisition";
import { repoPaths } from "./paths";

/** Docker reads and read-only volume probes for the PostgreSQL major guard. */
export const engineDocker: coreServices.DockerRunner = async (args) =>
  (await execa("docker", args, cliProcessOptions(60_000))).stdout;

export async function dockerCompose(
  args: string[],
  rootDir?: string,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const paths = repoPaths(rootDir);
  const result = await execa("docker", [...coreServices.stackComposeArgs(paths), ...args], {
    ...cliProcessOptions(),
    cwd: paths.infraDir,
    env: coreServices.composeEnvironment(),
    extendEnv: false,
    reject: false,
  });
  return {
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    exitCode: result.exitCode ?? 0,
  };
}

/**
 * Run a one-off `docker run` (not `docker compose run`). Used for ephemeral
 * helper containers — e.g. the deep-probe curl container — that attach to an
 * existing compose network via `--network`, a flag `docker compose run` does
 * not accept. It never pulls: the caller makes the image present first.
 */
export async function dockerRun(
  args: string[],
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const result = await execa("docker", ["run", coreServices.NO_PULL_FLAG, ...args], {
    ...cliProcessOptions(),
    reject: false,
  });
  return {
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    exitCode: result.exitCode ?? 0,
  };
}

export async function dockerComposeStream(args: string[]): Promise<number> {
  const paths = repoPaths();
  const sub = execa("docker", [...coreServices.stackComposeArgs(paths), ...args], {
    ...cliProcessOptions(),
    cwd: paths.infraDir,
    env: coreServices.composeEnvironment(),
    extendEnv: false,
    stdio: "inherit",
    reject: false,
  });
  const result = await sub;
  // A command killed by a signal reports 128 plus the signal's number, as a shell does.
  if (result.signal) return 128 + (constants.signals[result.signal] ?? 0);
  return result.exitCode ?? 1;
}

/** The local image id each reference names now, by service id, for a generation to record. */
export function localImageIds(
  references: Readonly<Record<string, string>>,
): Promise<Record<string, string>> {
  return coreServices.inspectLocalImageIds(
    references,
    async (args) =>
      (await execa("docker", args, { ...cliProcessOptions(), timeout: 15_000 })).stdout,
  );
}

/**
 * The local image id each reference names, after pulling the references this
 * host lacks: a generation that is about to start its services records every
 * image they run, also on a fresh installation. Each is pulled with its
 * service's credentials, a community service's without the host's. A
 * reference that cannot be pulled (a local tag not built yet) stays
 * unrecorded, with a warning that names it; starting it fails anyway.
 */
export async function pulledImageIds(
  references: Readonly<Record<string, string>>,
  loaded: readonly coreServices.LoadedService[],
  options: {
    run?: coreServices.PullRunner;
    infraDir?: string;
    warn?: (message: string) => void;
  } = {},
): Promise<Record<string, string>> {
  const present = await localImageIds(references);
  const missing = Object.keys(references).filter((id) => !Object.hasOwn(present, id));
  if (missing.length === 0) return present;
  const needs = coreServices.imageNeeds(
    {
      services: Object.fromEntries(
        Object.entries(references).map(([id, image]) => [id, { image }]),
      ),
    },
    missing,
    loaded,
    { withDependencies: false },
  );
  const pull = {
    run: options.run ?? imagePullRunner,
    infraDir: options.infraDir ?? repoPaths().infraDir,
    env: await imagePullEnvironmentFor(needs),
  };
  for (const need of needs) {
    // An image id names no registry; the generation simply cannot record it.
    if (/^sha256:[a-f0-9]{64}$/i.test(need.image)) continue;
    try {
      await coreServices.pullImage(need.image, need.credentials, {
        ...pull,
        ...(need.extensionId ? { extensionId: need.extensionId } : {}),
      });
    } catch (error) {
      if (!(error instanceof coreServices.ImagePullError)) throw error;
      options.warn?.(error.message);
    }
  }
  return localImageIds(references);
}

/** Whether the Docker daemon answers, to tell a failed command from a lost connection. */
export async function dockerDaemonReachable(): Promise<boolean> {
  const result = await execa("docker", ["info", "--format", "{{.ID}}"], {
    ...cliProcessOptions(),
    reject: false,
    timeout: 15_000,
  });
  return result.exitCode === 0;
}

/**
 * Return the subset of the given compose-service ids that have a container
 * currently running. Uses `docker compose ps` against the generated compose
 * file; services that aren't in the file or don't have a running container
 * are omitted. Silently returns an empty array when docker is unavailable or
 * the compose file hasn't been rendered yet — callers treat this as "we
 * couldn't verify, proceed with a warning".
 */
export async function runningComposeServices(serviceIds: string[]): Promise<string[]> {
  if (serviceIds.length === 0) return [];
  const result = await dockerCompose(["ps", "--status=running", "--services", ...serviceIds]);
  if (result.exitCode !== 0) return [];
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && serviceIds.includes(line));
}
/** Artifact movement must prove consumers stopped; acquisition failure is unknown. */
export async function runningComposeServicesStrict(
  serviceIds: string[],
  rootDir?: string,
): Promise<string[]> {
  if (!serviceIds.length) return [];
  const result = await dockerCompose(
    ["ps", "--status=running", "--services", ...serviceIds],
    rootDir,
  );
  if (result.exitCode !== 0)
    throw Error("Container state is unavailable; no prepared artifacts were moved");
  return result.stdout
    .split("\n")
    .map((value) => value.trim())
    .filter((value) => serviceIds.includes(value));
}
