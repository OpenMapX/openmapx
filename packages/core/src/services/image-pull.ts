import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { safeProcessDiagnostic } from "../diagnostics/scrub";
import { atomicWrite } from "../release-files";
import { agentStatePaths } from "./agent-state";
import { coordinatorPullReferenceIdentity } from "./coordinator-pull-reference";
import { readOwnedStateFile } from "./deployment";
import type { LoadedService } from "./types";

export type PullCredentials = "host" | "anonymous";
export const ANONYMOUS_REGISTRY_DIRNAME = "registry-anonymous";
export const NO_PULL_FLAG = "--pull=never";

export function anonymousRegistryDirectory(infraDir: string): string {
  return join(agentStatePaths(infraDir).directory, ANONYMOUS_REGISTRY_DIRNAME);
}

/** An empty, private Docker configuration, with no credential helpers or auths. */
export function prepareAnonymousRegistry(infraDir: string): string {
  // A relative or empty path would place it under the working directory.
  if (!isAbsolute(infraDir))
    throw new Error("The anonymous registry configuration needs an absolute instance directory");
  // The agent's own state directory, which every render and the agent's
  // startup prepare. Created here by another user, such as root running the
  // host CLI, the configuration would be that user's and stop the agent.
  const parent = agentStatePaths(infraDir).directory;
  const parentStats = lstatSync(parent, { throwIfNoEntry: false });
  if (!parentStats?.isDirectory() || parentStats.uid !== process.geteuid?.())
    throw new Error(
      `The operations agent's state directory ${parent} is missing or belongs to another user. Pull community images as the deployment's user, after the stack has been rendered.`,
    );
  const directory = anonymousRegistryDirectory(infraDir);
  if (!lstatSync(directory, { throwIfNoEntry: false })) mkdirSync(directory, { mode: 0o700 });
  const stats = lstatSync(directory);
  if (!stats.isDirectory() || stats.uid !== process.geteuid?.())
    throw new Error("The anonymous registry configuration is not an owned directory");
  chmodSync(directory, 0o700);
  const config = join(directory, "config.json");
  const configStats = lstatSync(config, { throwIfNoEntry: false });
  const repairWritableFile =
    configStats?.isFile() &&
    configStats.uid === process.geteuid?.() &&
    configStats.nlink === 1 &&
    (configStats.mode & 0o022) !== 0;
  const bytes = repairWritableFile ? null : readOwnedStateFile(config, 1024 * 1024);
  if (bytes?.toString("utf8") !== "{}") atomicWrite(config, "{}", 0o600);
  else chmodSync(config, 0o600);
  return directory;
}

export type PullRunner = (
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs?: number },
) => Promise<{ exitCode: number; stderr: string }>;

export interface PullOptions {
  run: PullRunner;
  infraDir: string;
  env: NodeJS.ProcessEnv;
  platform?: string;
  signal?: AbortSignal;
}

export class ImagePullError extends Error {
  constructor(
    readonly reference: string,
    readonly credentials: PullCredentials,
    message: string,
  ) {
    super(message);
    this.name = "ImagePullError";
  }
}

/** The only image acquisition path; anonymous callers never inherit the host's config. */
export async function pullImage(
  reference: string,
  credentials: PullCredentials,
  options: PullOptions & { extensionId?: string },
): Promise<void> {
  options.signal?.throwIfAborted();
  const env: NodeJS.ProcessEnv =
    credentials === "anonymous"
      ? { ...options.env, DOCKER_CONFIG: prepareAnonymousRegistry(options.infraDir) }
      : options.env;
  if (credentials === "anonymous") delete env.DOCKER_AUTH_CONFIG;
  const result = await options.run(
    ["image", "pull", ...(options.platform ? ["--platform", options.platform] : []), reference],
    { env, ...(options.signal ? { signal: options.signal } : {}) },
  );
  options.signal?.throwIfAborted();
  if (result.exitCode === 0) return;
  const firstLine = safeProcessDiagnostic(result.stderr.split(/\r?\n/, 1)[0] ?? "");
  // Leave room for the image reference and public sentence in the agent's diagnostic line.
  const diagnostic =
    Buffer.byteLength(firstLine) <= 2048
      ? firstLine
      : "[registry diagnostic omitted: output limit]";
  // An anonymous pull ran with an empty configuration, so its registry line
  // holds no host credential; it tells a private image from a typo, a DNS
  // failure or a rate limit.
  throw new ImagePullError(
    reference,
    credentials,
    credentials === "anonymous"
      ? `The image ${reference}${options.extensionId ? ` of ${options.extensionId}` : ""} could not be pulled without credentials. Community images must be publicly pullable.${diagnostic ? ` Docker reported: ${diagnostic}` : ""}`
      : `The image ${reference} could not be pulled${diagnostic ? `: ${diagnostic}` : ""}`,
  );
}

export interface ImageNeed {
  image: string;
  credentials: PullCredentials;
  serviceId?: string;
  extensionId?: string;
}

export function pullCredentialsFor(service: Pick<LoadedService, "extension">): PullCredentials {
  return service.extension ? "anonymous" : "host";
}

/**
 * The need for an image named only by its reference, such as one a retained
 * generation lists: the registered service whose repository it names decides
 * the credentials. Old and candidate generations may pin different tags of
 * that repository, and an old one can name a source no longer loaded, which
 * never inherits host credentials.
 */
export function imageNeedForReference(image: string, loaded: readonly LoadedService[]): ImageNeed {
  if (/^sha256:[a-f0-9]{64}$/i.test(image)) return { image, credentials: "host" };
  const repository = (reference: string) =>
    (coordinatorPullReferenceIdentity(reference).split("@")[0] ?? "").replace(/:[^/:]+$/, "");
  const matches = loaded.filter(
    (service) =>
      repository(`${service.manifest.container.image}:${service.manifest.container.tag}`) ===
      repository(image),
  );
  const service = matches.find((entry) => entry.extension) ?? matches[0];
  if (!service) return { image, credentials: "anonymous" };
  return {
    image,
    credentials: pullCredentialsFor(service),
    serviceId: service.manifest.id,
    ...(service.extension ? { extensionId: service.extension.id } : {}),
  };
}

export function imageNeeds(
  compose: {
    services: Record<string, { image?: string; depends_on?: Record<string, unknown> | string[] }>;
  },
  serviceIds: readonly string[],
  loaded: readonly LoadedService[],
  options: { withDependencies: boolean },
): ImageNeed[] {
  const visited = new Set<string>();
  const needs = new Map<string, ImageNeed>();
  const visit = (id: string) => {
    if (visited.has(id)) return;
    visited.add(id);
    const definition = compose.services[id];
    const service = loaded.find((entry) => entry.manifest.id === id);
    if (!definition?.image) throw new Error(`The service ${id} has no image`);
    if (!service) throw new Error(`The image source of ${id} is not registered`);
    const need: ImageNeed = {
      image: definition.image,
      credentials: pullCredentialsFor(service),
      serviceId: id,
      ...(service.extension ? { extensionId: service.extension.id } : {}),
    };
    // Sharing a reference with a built-in service never grants community pulls credentials.
    if (!needs.has(need.image) || need.credentials === "anonymous") needs.set(need.image, need);
    if (options.withDependencies) {
      const dependencies = definition.depends_on ?? [];
      for (const dependency of Array.isArray(dependencies)
        ? dependencies
        : Object.keys(dependencies))
        visit(dependency);
    }
  };
  for (const id of serviceIds) visit(id);
  return [...needs.values()];
}

/** Inspect one reference per call: Docker exits nonzero for a partially missing list. */
export async function presentImages(
  run: PullRunner,
  references: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<ReadonlySet<string>> {
  const present = new Set<string>();
  for (const reference of new Set(references)) {
    const result = await run(["image", "inspect", reference], { env, timeoutMs: 15_000 });
    if (result.exitCode === 0) present.add(reference);
  }
  return present;
}

export async function ensureImages(
  needs: readonly ImageNeed[],
  options: PullOptions,
): Promise<{ pulled: string[] }> {
  const unique = new Map<string, ImageNeed>();
  for (const need of needs) {
    if (!unique.has(need.image) || need.credentials === "anonymous") unique.set(need.image, need);
  }
  const run: PullRunner = (args, runOptions) => {
    options.signal?.throwIfAborted();
    return options.run(args, {
      ...runOptions,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  };
  const present = await presentImages(run, [...unique.keys()], options.env);
  options.signal?.throwIfAborted();
  const pulled: string[] = [];
  for (const need of unique.values()) {
    if (present.has(need.image)) continue;
    if (/^sha256:[a-f0-9]{64}$/i.test(need.image))
      throw new ImagePullError(
        need.image,
        need.credentials,
        `The image ${need.image} is not present, and an image id cannot be pulled`,
      );
    await pullImage(need.image, need.credentials, { ...options, extensionId: need.extensionId });
    pulled.push(need.image);
  }
  return { pulled };
}
