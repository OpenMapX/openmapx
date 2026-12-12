/**
 * How the CLI makes the images it starts present: every pull goes through the
 * one pull function, with the host's Docker configuration for built-in
 * images and an empty one for community images, so a pull of a community
 * image never sees the credentials of the operator's shell.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { services } from "@openmapx/core/server";
import { execa } from "execa";
import { parse } from "yaml";
import { cliProcessOptions } from "./execution-deadline";
import { repoPaths } from "./paths";

/** This process's environment for image commands: Docker's settings kept, the control context dropped. */
export function imagePullEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const result = { ...env };
  for (const key of [
    "OPENMAPX_CONTROL_EXECUTION",
    "OPENMAPX_CONTROL_CHILD",
    "OPENMAPX_BACKUP_STORE_LOCK_HELD",
  ])
    delete result[key];
  return result;
}

/** `docker image inspect` and `docker image pull` within the command's deadline, in exactly the environment given. */
export const imagePullRunner: services.PullRunner = async (args, options) => {
  const deadline = cliProcessOptions(options.timeoutMs);
  const signals = [
    "cancelSignal" in deadline ? deadline.cancelSignal : undefined,
    options.signal,
  ].filter((signal): signal is AbortSignal => signal !== undefined);
  const result = await execa("docker", [...args], {
    ...deadline,
    env: options.env,
    extendEnv: false,
    ...(signals.length > 0 ? { cancelSignal: AbortSignal.any(signals) } : {}),
    reject: false,
  });
  return { exitCode: result.exitCode ?? 1, stderr: String(result.stderr ?? "") };
};

/** The Docker context the CLI's commands use: `DOCKER_CONTEXT`, else the configuration's `currentContext`. */
function activeDockerContext(env: NodeJS.ProcessEnv): string | null {
  if (env.DOCKER_CONTEXT) return env.DOCKER_CONTEXT;
  const directory = env.DOCKER_CONFIG || (env.HOME ? join(env.HOME, ".docker") : null);
  if (!directory) return null;
  try {
    const config = JSON.parse(readFileSync(join(directory, "config.json"), "utf8")) as unknown;
    const current = (config as { currentContext?: unknown } | null)?.currentContext;
    return typeof current === "string" && current ? current : null;
  } catch {
    return null;
  }
}

/** The context's docker endpoint; `with` renders nothing when it is missing. */
const DOCKER_ENDPOINT_TEMPLATE = '{{with index .Endpoints "docker"}}{{.Host}}{{end}}';

/**
 * The environment for pulls of `needs`. An anonymous pull replaces
 * `DOCKER_CONFIG`, and with it the Docker context the configuration selects,
 * so under a context other than `default` the context's endpoint is resolved
 * once, with the host's configuration, and named in `DOCKER_HOST`: the pull
 * reaches the daemon the inspection and the start use. A context that cannot
 * be resolved refuses the pull.
 */
export async function imagePullEnvironmentFor(
  needs: readonly services.ImageNeed[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<NodeJS.ProcessEnv> {
  const result = imagePullEnvironment(env);
  if (result.DOCKER_HOST || !needs.some((need) => need.credentials === "anonymous")) return result;
  const context = activeDockerContext(result);
  if (!context || context === "default") return result;
  const inspected = await execa(
    "docker",
    ["context", "inspect", "--format", DOCKER_ENDPOINT_TEMPLATE, context],
    { ...cliProcessOptions(15_000), env: result, extendEnv: false, reject: false },
  );
  // A context without a docker endpoint renders nothing.
  const host = String(inspected.stdout ?? "").trim();
  if (inspected.exitCode !== 0 || !host)
    throw new Error(
      `The Docker endpoint of the active context ${context} could not be resolved, so community images cannot be pulled without credentials on it. Set DOCKER_HOST to the context's endpoint, or use the default context.`,
    );
  const pinned: NodeJS.ProcessEnv = { ...result, DOCKER_HOST: host };
  delete pinned.DOCKER_CONTEXT;
  return pinned;
}

export interface ImageAcquisitionOptions {
  infraDir?: string;
  run?: services.PullRunner;
  platform?: string;
  signal?: AbortSignal;
}

/**
 * Inspections and host pulls run in this process's environment. The active
 * context's endpoint is resolved only when an anonymous pull actually runs,
 * so a start whose images are all present never inspects the context.
 */
async function pullOptions(
  options: ImageAcquisitionOptions,
  needs: readonly services.ImageNeed[],
): Promise<services.PullOptions> {
  const infraDir = options.infraDir ?? repoPaths().infraDir;
  const base = options.run ?? imagePullRunner;
  const anonymous = needs.filter((need) => need.credentials === "anonymous");
  let pinned: Promise<NodeJS.ProcessEnv> | undefined;
  const run: services.PullRunner = async (args, runOptions) => {
    if (
      args[1] !== "pull" ||
      anonymous.length === 0 ||
      runOptions.env.DOCKER_CONFIG !== services.anonymousRegistryDirectory(infraDir)
    )
      return base(args, runOptions);
    pinned ??= imagePullEnvironmentFor(anonymous);
    const { DOCKER_HOST } = await pinned;
    const env = { ...runOptions.env };
    if (DOCKER_HOST) {
      env.DOCKER_HOST = DOCKER_HOST;
      delete env.DOCKER_CONTEXT;
    }
    return base(args, { ...runOptions, env });
  };
  return {
    infraDir,
    env: imagePullEnvironment(),
    run,
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  };
}

/**
 * Makes built-in images present, pulling the missing ones with the host's
 * configuration. A host pull reads no instance state, so none is located.
 */
export async function ensureHostImages(
  images: readonly string[],
  options: ImageAcquisitionOptions = {},
): Promise<{ pulled: string[] }> {
  const needs = images.map((image) => ({ image, credentials: "host" as const }));
  return services.ensureImages(needs, await pullOptions({ infraDir: "", ...options }, needs));
}

/** The registered services, whose `extension` decides each image's credentials. */
export async function registeredImageSources(
  rootDir: string = repoPaths().root,
): Promise<services.LoadedService[]> {
  const registry = new services.ServiceRegistry({ rootDir });
  await registry.load();
  return registry.list();
}

type ComposeImages = Parameters<typeof services.imageNeeds>[0];

/** The services of the compose file `stackComposeArgs` names for `paths`, the one Compose then runs. */
function renderedCompose(paths: { infraDir: string; composePath: string }): ComposeImages {
  const args = services.stackComposeArgs(paths);
  const file = args[args.lastIndexOf("-f") + 1];
  if (!file) throw new Error("The stack's compose file is unavailable");
  const compose = parse(readFileSync(file, "utf8")) as Partial<ComposeImages> | null;
  return { services: compose?.services ?? {} };
}

export interface ComposeImageOptions extends ImageAcquisitionOptions {
  /** False exactly where the Compose command passes `--no-deps`. */
  withDependencies: boolean;
  paths?: { root?: string; infraDir: string; composePath: string };
  loaded?: readonly services.LoadedService[];
}

async function composeNeeds(
  serviceIds: readonly string[] | "all",
  options: ComposeImageOptions,
): Promise<{ needs: services.ImageNeed[]; infraDir: string }> {
  const paths = options.paths ?? repoPaths();
  const compose = renderedCompose(paths);
  const loaded = options.loaded ?? (await registeredImageSources(paths.root ?? repoPaths().root));
  const ids = serviceIds === "all" ? Object.keys(compose.services) : serviceIds;
  return {
    needs: services.imageNeeds(compose, ids, loaded, {
      withDependencies: options.withDependencies,
    }),
    infraDir: paths.infraDir,
  };
}

/**
 * Makes the images of the stack's services present before a Compose command
 * starts them, and with dependencies those of the services they depend on.
 * Each missing image is pulled with its service's credentials.
 */
export async function ensureComposeImages(
  serviceIds: readonly string[],
  options: ComposeImageOptions,
): Promise<{ pulled: string[] }> {
  const { needs, infraDir } = await composeNeeds(serviceIds, options);
  return services.ensureImages(needs, await pullOptions({ infraDir, ...options }, needs));
}

/**
 * Pulls the images of the stack's services again, present or not, as an
 * update does to take a moved tag; "all" pulls every service's. An image id
 * cannot be pulled, so it is only required to be present.
 */
export async function pullComposeImages(
  serviceIds: readonly string[] | "all",
  options: Omit<ComposeImageOptions, "withDependencies">,
): Promise<string[]> {
  const { needs, infraDir } = await composeNeeds(serviceIds, {
    ...options,
    withDependencies: false,
  });
  const pull = await pullOptions({ infraDir, ...options }, needs);
  const pulled: string[] = [];
  for (const need of needs) {
    if (/^sha256:[a-f0-9]{64}$/i.test(need.image)) {
      await services.ensureImages([need], pull);
      continue;
    }
    await services.pullImage(need.image, need.credentials, {
      ...pull,
      ...(need.extensionId ? { extensionId: need.extensionId } : {}),
    });
    pulled.push(need.image);
  }
  return pulled;
}

/**
 * Makes the images a retained generation lists present, by reference only:
 * the registered service of each image's repository decides its credentials,
 * and a reference no registered service names is pulled anonymously.
 */
export async function ensureReferencedImages(
  references: readonly string[],
  options: ImageAcquisitionOptions & {
    infraDir: string;
    loaded?: readonly services.LoadedService[];
  },
): Promise<{ pulled: string[] }> {
  // The instance whose generation lists them: its registry, its anonymous configuration.
  const loaded =
    options.loaded ?? (await registeredImageSources(resolve(options.infraDir, "..", "..")));
  const needs = references.map((reference) => services.imageNeedForReference(reference, loaded));
  return services.ensureImages(needs, await pullOptions(options, needs));
}

type BuildRunner = (
  command: string,
  args: string[],
  options: { cwd?: string; stdio?: "inherit" | "pipe" },
) => Promise<void>;

/**
 * The image commands of a data build through the build's own runner, which
 * rejects on failure. Its images are built-in, pulled with the host's
 * configuration, which is the runner's own environment.
 */
function buildImageRunner(runner: BuildRunner, cwd: string): services.PullRunner {
  return async (args) => {
    try {
      await runner("docker", [...args], { cwd, stdio: "pipe" });
      return { exitCode: 0, stderr: "" };
    } catch (error) {
      const stderr = (error as { stderr?: unknown }).stderr;
      return {
        exitCode: 1,
        stderr: typeof stderr === "string" && stderr ? stderr : (error as Error).message,
      };
    }
  };
}

/** Makes a data build's built-in images present through its runner before its first run. */
export function ensureBuildImages(
  images: readonly string[],
  runner: BuildRunner,
  options: { cwd: string; infraDir: string },
): Promise<{ pulled: string[] }> {
  return ensureHostImages(images, {
    infraDir: options.infraDir,
    run: buildImageRunner(runner, options.cwd),
  });
}
