/**
 * The PostgreSQL major guard. From PostgreSQL 18 on, the official images keep
 * the cluster in a versioned directory below the mount, so an image of
 * another major on the same volume would start a new, empty cluster beside
 * the old one. A service whose image sets `PG_MAJOR` is therefore held at
 * the image the current generation pins while its volumes hold a cluster and
 * none of the image's major.
 */
import type { EngineHold } from "../ops/contract";
import {
  composeServiceVolumes,
  currentConfigurationGeneration,
  type RenderConfigurationOptions,
  readGenerationEngineHolds,
  readGenerationServiceVolumes,
  renderConfiguration,
  retainedRevisionIds,
} from "./configuration-generation";
import { RELEASE_PINNED_SERVICE_IDS } from "./core-service-ids";
import { NO_PULL_FLAG } from "./image-pull";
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
const FIND_PG_VERSION = `for tool in ${PROBE_TOOLS.join(" ")}; do command -v "$tool" >/dev/null 2>&1 || { echo "openmapx-probe-missing $tool"; exit 0; }; done; timeout 30 find /data -mindepth 2 -maxdepth 3 -name PG_VERSION -exec sh -c 'for f; do if line=$(head -n 1 "$f") && [ -n "$line" ]; then case "$line" in *[![:space:]]*) printf "%s\\n" "$line";; *) echo invalid;; esac; else echo invalid; fi; done' _ {} +`;
/** Marks the probe containers, so that one a killed caller left behind is removed before the next. */
const PROBE_LABEL = "openmapx.engine-probe";
const PG_MAJOR = /^PG_MAJOR=(\d{1,4})$/;
const PG_VERSION = /^(\d{1,4})(?:\.\d{1,4})?$/;
const MAX_FOUND_MAJORS = 16;

export class EngineMajorMismatchError extends Error {}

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
    await input.run(["image", "inspect", input.inspectImage]);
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

/** A retained generation is immutable. Even a matching old cluster can be stale. */
export async function assertRollbackEngineMajors(
  infraDir: string,
  revisionId: string,
  run: DockerRunner,
): Promise<void> {
  const services = readGenerationServiceVolumes(infraDir, revisionId);
  const pinned = new Set<string>(RELEASE_PINNED_SERVICE_IDS);
  for (const [serviceId, { image, volumes }] of Object.entries(services)) {
    if (!image || pinned.has(serviceId) || !volumes.length) continue;
    const major = await readImagePostgresMajor(image, run);
    if (major === null) continue;
    for (const volumeName of volumes) {
      if (!(await volumeExists(volumeName, run))) continue;
      const found = await readVolumePostgresMajors({
        serviceId,
        volumeName,
        inspectImage: image,
        run,
      });
      if (found.some((value) => value > major))
        throw new EngineMajorMismatchError(
          `Rollback refused for ${serviceId}: PostgreSQL ${major} is older than a cluster in ${volumeName} (found ${found.join(", ")}). Restore a compatible backup or fix forward.`,
        );
    }
  }
}

/**
 * Check changed engines and newly enabled services against their candidate
 * volumes. Without a compatible image to hold, an incompatible cluster blocks
 * re-enablement until a compatible image is available or the cluster is migrated.
 *
 * A candidate image that cannot be inspected refuses the render (it throws
 * `EngineImageUnreadableError`) unless the current image is readable and sets
 * no `PG_MAJOR`. With `unreadableCandidate: "undecided"`, as a plan passes
 * before its images are pulled, such a service is neither held nor refused;
 * apply and commit then decide with the pulled image.
 */
export async function engineHolds(input: {
  infraDir: string;
  candidateServices: ReturnType<typeof composeServiceVolumes>;
  run: DockerRunner;
  prepareImage?: (serviceId: string, image: string) => Promise<void>;
  unreadableCandidate?: "refuse" | "undecided";
}): Promise<EngineHold[]> {
  const revisionId = currentConfigurationGeneration(input.infraDir);
  if (revisionId === null) return [];
  const current = readGenerationServiceVolumes(input.infraDir, revisionId);
  const pinned = new Set<string>(RELEASE_PINNED_SERVICE_IDS);
  const holds: EngineHold[] = [];
  for (const serviceId of Object.keys(input.candidateServices).sort()) {
    const service = input.candidateServices[serviceId];
    const candidate = service?.image;
    const before = current[serviceId]?.image;
    if (!candidate || pinned.has(serviceId) || before === candidate || !service.volumes.length)
      continue;
    // A disabled service may still have data. Check for it before requiring its image.
    const retained: string[] = [];
    if (!before) {
      for (const volume of service.volumes)
        if (await volumeExists(volume, input.run)) retained.push(volume);
      if (!retained.length) continue;
    }
    await input.prepareImage?.(serviceId, candidate);
    let imageMajor: number | null;
    try {
      imageMajor = await readImagePostgresMajor(candidate, input.run);
    } catch (error) {
      if (!(error instanceof EngineImageUnreadableError)) throw error;
      if (input.unreadableCandidate === "undecided") continue;
      // A service that does not run PostgreSQL today has no cluster to lose.
      if (before && (await readOptionalPostgresMajor(before, input.run)) === null) continue;
      throw new EngineImageUnreadableError(
        candidate,
        `The image ${candidate} of ${serviceId} cannot be read to check its PostgreSQL major. Pull it and apply again.`,
        { cause: error },
      );
    }
    if (imageMajor === null) continue;
    // A current image that cannot be read is taken as another major: its volumes are read.
    if (before && (await readOptionalPostgresMajor(before, input.run)) === imageMajor) continue;
    const found = new Set<number>();
    for (const volumeName of before ? service.volumes : retained) {
      if (before && !(await volumeExists(volumeName, input.run))) continue;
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
    if (postgresMajorHold(serviceId, imageMajor, foundMajors).held) {
      let heldImage = before;
      let unreadableImage: string | undefined;
      if (!heldImage) {
        // A subset render or a disable can omit a previously held service.
        const checked = new Set([candidate]);
        for (const id of retainedRevisionIds(input.infraDir)) {
          if (id === revisionId) continue;
          const image = readGenerationServiceVolumes(input.infraDir, id)[serviceId]?.image;
          if (!image || checked.has(image)) continue;
          checked.add(image);
          const major = await readOptionalPostgresMajor(image, input.run);
          if (major === undefined) unreadableImage ??= image;
          if (typeof major === "number" && found.has(major)) {
            heldImage = image;
            break;
          }
        }
      }
      if (!heldImage) {
        const advice = unreadableImage
          ? `Pull ${unreadableImage} and apply again, or back up and migrate the cluster.`
          : "Back up and migrate the cluster before enabling it.";
        throw new EngineMajorMismatchError(
          `Cannot enable ${serviceId}. Its volumes hold PostgreSQL ${foundMajors.join(", ")} and its image requires PostgreSQL ${imageMajor}. ${advice}`,
        );
      }
      holds.push({
        serviceId,
        imageMajor,
        foundMajors: foundMajors.slice(0, MAX_FOUND_MAJORS),
        heldImage,
      });
    }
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
 * a compatible retained image, and the holds to record.
 */
export async function holdEngineServices(
  options: RenderConfigurationOptions,
  run: DockerRunner,
  prepareImage?: (serviceId: string, image: string) => Promise<void>,
): Promise<{ services: LoadedService[]; holds: EngineHold[] }> {
  const render = renderConfiguration(options);
  const holds = await engineHolds({
    infraDir: options.infraDir,
    candidateServices: composeServiceVolumes(render.rendered.composeYaml),
    run,
    ...(prepareImage ? { prepareImage } : {}),
  });
  return { services: holdServices(options.services, holds), holds };
}
