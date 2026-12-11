/**
 * The PostgreSQL major guard. From PostgreSQL 18 on, the official images keep
 * the cluster in a versioned directory below the mount, so an image of
 * another major on the same volume would start a new, empty cluster beside
 * the old one. A service whose image sets `PG_MAJOR` is therefore held at
 * the image the current generation pins while its volumes hold a cluster and
 * none of the image's major.
 */
import { JSON_SCHEMA, load as loadYaml } from "js-yaml";
import type { EngineHold } from "../ops/contract";
import {
  currentConfigurationGeneration,
  type RenderConfigurationOptions,
  readGenerationEngineHolds,
  readGenerationServiceVolumes,
  renderConfiguration,
} from "./configuration-generation";
import { RELEASE_PINNED_SERVICE_IDS } from "./core-service-ids";
import { ensureImages, NO_PULL_FLAG } from "./image-pull";
import type { LoadedService, ServiceManifest } from "./types";

export type { EngineHold };

/** Runs `docker` with these arguments and returns its standard output; rejects when it fails. */
export type DockerRunner = (args: string[]) => Promise<string>;

/** The commands the probe runs from the inspected image; an image without one cannot be probed. */
const PROBE_TOOLS = ["timeout", "find", "head"] as const;
/** What the probe prints, alone, when the image lacks one of {@link PROBE_TOOLS}. */
const MISSING_TOOL = /^openmapx-probe-missing (\S+)$/;
/**
 * Prints the first line of every `PG_VERSION` one or two directories below
 * the volume's mount, each ended by a newline of its own so that files
 * without one do not join, and stops after 30 seconds on slow storage. An
 * image without one of the commands this needs prints only which one.
 */
const FIND_PG_VERSION = `for tool in ${PROBE_TOOLS.join(" ")}; do command -v "$tool" >/dev/null 2>&1 || { echo "openmapx-probe-missing $tool"; exit 0; }; done; timeout 30 find /data -mindepth 2 -maxdepth 3 -name PG_VERSION -exec sh -c 'for f; do head -n 1 "$f"; echo; done' _ {} +`;
/** Marks the probe containers, so that one a killed caller left behind is removed before the next. */
const PROBE_LABEL = "openmapx.engine-probe";
const PG_MAJOR = /^PG_MAJOR=(\d{1,4})$/;
const PG_VERSION = /^(\d{1,4})(?:\.\d{1,4})?$/;
const MAX_FOUND_MAJORS = 16;

/** An image whose configuration cannot be read: absent, a Docker error, or output that is not one. */
export class EngineImageUnreadableError extends Error {
  constructor(
    readonly image: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "EngineImageUnreadableError";
  }
}

/** Held when the volumes hold a cluster and none of the image's major; a fresh volume is never held. */
export function postgresMajorHold(
  _serviceId: string,
  imageMajor: number,
  foundMajors: readonly number[],
): { held: boolean } {
  return { held: foundMajors.length > 0 && !foundMajors.includes(imageMajor) };
}

/**
 * The `PG_MAJOR` the image's configuration sets, or null when it sets none.
 * Throws `EngineImageUnreadableError` when the configuration cannot be read,
 * so that an absent image is never taken for one without PostgreSQL.
 */
export async function readImagePostgresMajor(
  image: string,
  run: DockerRunner,
): Promise<number | null> {
  let env: unknown;
  try {
    env = JSON.parse(await run(["image", "inspect", "--format", "{{json .Config.Env}}", image]));
  } catch (error) {
    throw new EngineImageUnreadableError(image, `The image ${image} cannot be inspected`, {
      cause: error,
    });
  }
  if (!Array.isArray(env))
    throw new EngineImageUnreadableError(image, `The image ${image} has no readable environment`);
  const entry = env.find(
    (value): value is string => typeof value === "string" && value.startsWith("PG_MAJOR="),
  );
  if (entry === undefined) return null;
  const major = Number(PG_MAJOR.exec(entry)?.[1]);
  if (!(major > 0))
    throw new EngineImageUnreadableError(image, `The image ${image} sets an unreadable PG_MAJOR`);
  return major;
}

/**
 * Removes the stopped probe containers of the service an earlier probe left
 * behind, for instance when its caller was killed. A running probe may belong
 * to another caller and ends itself within its timeout, so it is left alone.
 * Idempotent: a container removed meanwhile by someone else is not an error,
 * one that remains is.
 */
async function removeLeftoverProbes(serviceId: string, run: DockerRunner): Promise<void> {
  const list = async () =>
    (
      await run([
        "ps",
        "--all",
        "--quiet",
        "--filter",
        `label=${PROBE_LABEL}=${serviceId}`,
        "--filter",
        "status=exited",
        "--filter",
        "status=created",
        "--filter",
        "status=dead",
      ])
    )
      .split(/\r?\n/)
      .map((id) => id.trim())
      .filter(Boolean);
  const leftovers = await list();
  if (leftovers.length === 0) return;
  try {
    await run(["rm", "--force", ...leftovers]);
  } catch (error) {
    if ((await list()).length > 0)
      throw new Error(`a stopped probe container of ${serviceId} cannot be removed`, {
        cause: error,
      });
  }
}

/**
 * The majors of the clusters in a volume: every `PG_VERSION` in a directory
 * one or two levels below its mount, read by a throwaway container of
 * `inspectImage` without network or capabilities beyond reading, with its
 * root file system and the volume mounted read-only. Throws "could not
 * inspect the database volume of <service>: <reason>" when the image lacks a
 * command the probe needs or the probe fails.
 */
export async function readVolumePostgresMajors(input: {
  serviceId: string;
  volumeName: string;
  inspectImage: string;
  run: DockerRunner;
}): Promise<number[]> {
  const refuse = (reason: string, cause?: unknown): never => {
    throw new Error(
      `could not inspect the database volume of ${input.serviceId}: ${reason}`,
      cause === undefined ? undefined : { cause },
    );
  };
  try {
    await removeLeftoverProbes(input.serviceId, input.run);
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error), error);
  }
  let output: string;
  try {
    await ensureImages([{ image: input.inspectImage, credentials: "host" }], {
      infraDir: "",
      env: process.env,
      run: async (args) => {
        try {
          await input.run([...args]);
          return { exitCode: 0, stderr: "" };
        } catch (error) {
          const stderr = (error as { stderr?: unknown }).stderr;
          return { exitCode: 1, stderr: typeof stderr === "string" ? stderr : "" };
        }
      },
    });
    output = await input.run([
      "run",
      NO_PULL_FLAG,
      "--rm",
      "--label",
      `${PROBE_LABEL}=${input.serviceId}`,
      "--network",
      "none",
      "--read-only",
      "--cap-drop",
      "ALL",
      // Root reads the data directory, which only its owner may list.
      "--cap-add",
      "DAC_READ_SEARCH",
      "--security-opt",
      "no-new-privileges",
      "-v",
      `${input.volumeName}:/data:ro`,
      "--entrypoint",
      "sh",
      input.inspectImage,
      "-c",
      FIND_PG_VERSION,
    ]);
  } catch (error) {
    return refuse(
      `the probe container of ${input.inspectImage} on volume ${input.volumeName} failed (${error instanceof Error ? error.message : String(error)})`,
      error,
    );
  }
  const majors = new Set<number>();
  for (const line of output.split(/\r?\n/)) {
    const value = line.trim();
    if (!value) continue;
    const missing = MISSING_TOOL.exec(value);
    if (missing)
      return refuse(
        `its image ${input.inspectImage} has no \`${missing[1]}\` command, which the probe of volume ${input.volumeName} needs`,
      );
    const version = PG_VERSION.exec(value);
    if (!version) return refuse(`volume ${input.volumeName} holds an unreadable PG_VERSION`);
    majors.add(Number(version[1]));
  }
  return [...majors].sort((a, b) => a - b);
}

/** The image's `PG_MAJOR`, null when it sets none, and undefined when it cannot be read. */
async function readOptionalPostgresMajor(
  image: string,
  run: DockerRunner,
): Promise<number | null | undefined> {
  try {
    return await readImagePostgresMajor(image, run);
  } catch (error) {
    if (error instanceof EngineImageUnreadableError) return undefined;
    throw error;
  }
}

/** Whether Docker has a volume of exactly this name; `docker run` would create a missing one. */
async function volumeExists(volumeName: string, run: DockerRunner): Promise<boolean> {
  const names = await run(["volume", "ls", "--quiet", "--filter", `name=${volumeName}`]);
  return names.split(/\r?\n/).some((name) => name.trim() === volumeName);
}

/**
 * The services the guard holds for a render whose enabled services run
 * `candidateImages`, by service id. Only a service whose candidate image sets
 * another `PG_MAJOR` than the image the current generation pins can be held,
 * so only then are its volumes read. A held service keeps that image.
 *
 * A candidate image that cannot be inspected refuses the render (it throws
 * `EngineImageUnreadableError`) unless the current image is readable and sets
 * no `PG_MAJOR`. With `unreadableCandidate: "undecided"`, as a plan passes
 * before its images are pulled, such a service is neither held nor refused;
 * apply and commit then decide with the pulled image.
 */
export async function engineHolds(input: {
  infraDir: string;
  candidateImages: Readonly<Record<string, string>>;
  run: DockerRunner;
  unreadableCandidate?: "refuse" | "undecided";
}): Promise<EngineHold[]> {
  const revisionId = currentConfigurationGeneration(input.infraDir);
  if (revisionId === null) return [];
  const current = readGenerationServiceVolumes(input.infraDir, revisionId);
  const pinned = new Set<string>(RELEASE_PINNED_SERVICE_IDS);
  const holds: EngineHold[] = [];
  for (const serviceId of Object.keys(input.candidateImages).sort()) {
    const candidate = input.candidateImages[serviceId];
    const before = current[serviceId];
    if (
      !candidate ||
      pinned.has(serviceId) ||
      !before?.image ||
      before.image === candidate ||
      before.volumes.length === 0
    )
      continue;
    let imageMajor: number | null;
    try {
      imageMajor = await readImagePostgresMajor(candidate, input.run);
    } catch (error) {
      if (!(error instanceof EngineImageUnreadableError)) throw error;
      if (input.unreadableCandidate === "undecided") continue;
      // A service that does not run PostgreSQL today has no cluster to lose.
      if ((await readOptionalPostgresMajor(before.image, input.run)) === null) continue;
      throw new EngineImageUnreadableError(
        candidate,
        `The image ${candidate} of ${serviceId} cannot be read to check its PostgreSQL major. Pull it and apply again.`,
        { cause: error },
      );
    }
    if (imageMajor === null) continue;
    // A current image that cannot be read is taken as another major: its volumes are read.
    if ((await readOptionalPostgresMajor(before.image, input.run)) === imageMajor) continue;
    const found = new Set<number>();
    for (const volumeName of before.volumes) {
      if (!(await volumeExists(volumeName, input.run))) continue;
      // The candidate image is present: its configuration was just read.
      for (const major of await readVolumePostgresMajors({
        serviceId,
        volumeName,
        inspectImage: candidate,
        run: input.run,
      }))
        found.add(major);
    }
    const foundMajors = [...found].sort((a, b) => a - b);
    if (postgresMajorHold(serviceId, imageMajor, foundMajors).held)
      holds.push({
        serviceId,
        imageMajor,
        foundMajors: foundMajors.slice(0, MAX_FOUND_MAJORS),
        heldImage: before.image,
      });
  }
  return holds;
}

/** The holds the current generation records in `engine-holds.json`; empty when the file is absent. */
export function readEngineHolds(infraDir: string): EngineHold[] {
  const revisionId = currentConfigurationGeneration(infraDir);
  return revisionId === null ? [] : readGenerationEngineHolds(infraDir, revisionId);
}

/** `repository[:tag][@digest]` as a container definition's image fields. */
export function heldServiceContainer(
  container: ServiceManifest["container"],
  reference: string,
): ServiceManifest["container"] {
  const [named = "", digest, ...extra] = reference.split("@");
  const colon = named.lastIndexOf(":");
  const tagged = colon > named.lastIndexOf("/");
  if (extra.length > 0 || !named) throw new Error(`Invalid held image reference ${reference}`);
  const { digest: _previous, ...rest } = container;
  return {
    ...rest,
    image: tagged ? named.slice(0, colon) : named,
    tag: tagged ? named.slice(colon + 1) : "latest",
    ...(digest ? { digest } : {}),
  };
}

/** The services, each held one rendering its held image. */
export function holdServices(
  services: readonly LoadedService[],
  holds: readonly EngineHold[],
): LoadedService[] {
  const held = new Map(holds.map((hold) => [hold.serviceId, hold.heldImage]));
  return services.map((service) => {
    const reference = held.get(service.manifest.id);
    if (reference === undefined) return service;
    return {
      ...service,
      manifest: {
        ...service.manifest,
        container: heldServiceContainer(service.manifest.container, reference),
      },
    };
  });
}

/**
 * The guard for a commit of `options`: its services with each held one at
 * the image the current generation pins, and the holds to record.
 */
export async function holdEngineServices(
  options: RenderConfigurationOptions,
  run: DockerRunner,
): Promise<{ services: LoadedService[]; holds: EngineHold[] }> {
  const render = renderConfiguration(options);
  const composed =
    (
      loadYaml(render.rendered.composeYaml, { schema: JSON_SCHEMA }) as {
        services?: Record<string, { image?: unknown }>;
      }
    )?.services ?? {};
  const candidateImages = Object.fromEntries(
    render.resolved.enabled.flatMap((service) => {
      const image = composed[service.manifest.id]?.image;
      return typeof image === "string" ? [[service.manifest.id, image]] : [];
    }),
  );
  const holds = await engineHolds({ infraDir: options.infraDir, candidateImages, run });
  return { services: holdServices(options.services, holds), holds };
}
