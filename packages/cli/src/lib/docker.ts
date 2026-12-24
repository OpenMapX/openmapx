import { constants } from "node:os";
import { services as coreServices } from "@openmapx/core/server";
import { execa } from "execa";
import { cliProcessOptions } from "./execution-deadline";
import { imagePullEnvironmentFor, imagePullRunner } from "./image-acquisition";
import { repoPaths } from "./paths";

/** Docker reads and read-only volume probes for the PostgreSQL major guard. */
export const engineDocker: coreServices.DockerRunner = async (args) =>
  (await execa("docker", args, cliProcessOptions(60_000))).stdout;

/**
 * The exit code to report for a finished process. One killed by a signal
 * reports 128 plus the signal's number, as a shell does, and one that never
 * started reports 1: neither has an exit code of its own.
 */
export function processExitCode(result: { exitCode?: number; signal?: string }): number {
  if (result.signal) return 128 + (constants.signals[result.signal as NodeJS.Signals] ?? 0);
  return result.exitCode ?? 1;
}

function runCompose(args: string[], rootDir?: string) {
  const paths = repoPaths(rootDir);
  return execa("docker", [...coreServices.stackComposeArgs(paths), ...args], {
    ...cliProcessOptions(),
    cwd: paths.infraDir,
    env: coreServices.composeEnvironment(),
    extendEnv: false,
    reject: false,
  });
}
export async function dockerCompose(
  args: string[],
  rootDir?: string,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const result = await runCompose(args, rootDir);
  return {
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    exitCode: processExitCode(result),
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
    exitCode: processExitCode(result),
  };
}

export async function dockerComposeStream(args: string[]): Promise<number> {
  const paths = repoPaths();
  const result = await execa("docker", [...coreServices.stackComposeArgs(paths), ...args], {
    ...cliProcessOptions(),
    cwd: paths.infraDir,
    env: coreServices.composeEnvironment(),
    extendEnv: false,
    stdio: "inherit",
    reject: false,
  });
  return processExitCode(result);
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

/** Query the whole deployment. A consumer omitted from this deployment
 * must not cause Compose to reject the other names. */
export async function runningComposeServices(
  serviceIds: string[],
  rootDir?: string,
): Promise<string[]> {
  if (serviceIds.length === 0) return [];
  const result = await runCompose(["ps", "--status=running", "--services"], rootDir);
  if (result.exitCode !== 0) throw Error("Compose inspection failed");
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
  try {
    return await runningComposeServices(serviceIds, rootDir);
  } catch (error) {
    throw Error("Container state is unavailable; no prepared artifacts were moved", {
      cause: error,
    });
  }
}
