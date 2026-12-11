/**
 * How the CLI makes the images it starts present: every pull goes through the
 * one pull function, with the host's Docker configuration for built-in
 * images and an empty one for community images, so a pull of a community
 * image never sees the credentials of the operator's shell.
 */
import { readFileSync } from "node:fs";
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

export interface ImageAcquisitionOptions {
  infraDir?: string;
  run?: services.PullRunner;
  platform?: string;
  signal?: AbortSignal;
}

function pullOptions(options: ImageAcquisitionOptions): services.PullOptions {
  return {
    infraDir: options.infraDir ?? repoPaths().infraDir,
    env: imagePullEnvironment(),
    run: options.run ?? imagePullRunner,
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  };
}

/**
 * Makes built-in images present, pulling the missing ones with the host's
 * configuration. A host pull reads no instance state, so none is located.
 */
export function ensureHostImages(
  images: readonly string[],
  options: ImageAcquisitionOptions = {},
): Promise<{ pulled: string[] }> {
  return services.ensureImages(
    images.map((image) => ({ image, credentials: "host" as const })),
    pullOptions({ infraDir: "", ...options }),
  );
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
  return services.ensureImages(needs, pullOptions({ infraDir, ...options }));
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
  const pull = pullOptions({ infraDir, ...options });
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
  options: ImageAcquisitionOptions & { loaded?: readonly services.LoadedService[] } = {},
): Promise<{ pulled: string[] }> {
  const loaded = options.loaded ?? (await registeredImageSources());
  return services.ensureImages(
    references.map((reference) => services.imageNeedForReference(reference, loaded)),
    pullOptions(options),
  );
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
