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
import type { LoadedService, ServiceManifest } from "./types";

export type { EngineHold };

/** Runs `docker` with these arguments and returns its standard output; rejects when it fails. */
export type DockerRunner = (args: string[]) => Promise<string>;

/** Lists every `PG_VERSION` one or two directories below the volume's mount. */
const FIND_PG_VERSION = "find /data -mindepth 2 -maxdepth 3 -name PG_VERSION -exec cat {} +";
const PG_MAJOR = /^PG_MAJOR=(\d{1,4})$/;
const PG_VERSION = /^(\d{1,4})(?:\.\d{1,4})?$/;
const MAX_FOUND_MAJORS = 16;

/** Held when the volumes hold a cluster and none of the image's major; a fresh volume is never held. */
export function postgresMajorHold(
  _serviceId: string,
  imageMajor: number,
  foundMajors: readonly number[],
): { held: boolean } {
  return { held: foundMajors.length > 0 && !foundMajors.includes(imageMajor) };
}

/** The `PG_MAJOR` the image's configuration sets, or null when it sets none or is not present locally. */
export async function readImagePostgresMajor(
  image: string,
  run: DockerRunner,
): Promise<number | null> {
  let env: unknown;
  try {
    env = JSON.parse(await run(["image", "inspect", "--format", "{{json .Config.Env}}", image]));
  } catch {
    return null;
  }
  if (!Array.isArray(env)) return null;
  const entry = env.find(
    (value): value is string => typeof value === "string" && value.startsWith("PG_MAJOR="),
  );
  const major = entry === undefined ? null : PG_MAJOR.exec(entry);
  return major ? Number(major[1]) || null : null;
}

/**
 * The majors of the clusters in a volume: every `PG_VERSION` in a directory
 * one or two levels below its mount, read by a throwaway container of
 * `inspectImage` without network, with the volume mounted read-only.
 */
export async function readVolumePostgresMajors(input: {
  volumeName: string;
  inspectImage: string;
  run: DockerRunner;
}): Promise<number[]> {
  const output = await input.run([
    "run",
    "--rm",
    "--pull",
    "never",
    "--network",
    "none",
    "--read-only",
    "-v",
    `${input.volumeName}:/data:ro`,
    "--entrypoint",
    "sh",
    input.inspectImage,
    "-c",
    FIND_PG_VERSION,
  ]);
  const majors = new Set<number>();
  for (const line of output.split(/\r?\n/)) {
    const value = line.trim();
    if (!value) continue;
    const version = PG_VERSION.exec(value);
    if (!version) throw new Error(`Volume ${input.volumeName} holds an unreadable PG_VERSION`);
    majors.add(Number(version[1]));
  }
  return [...majors].sort((a, b) => a - b);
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
 */
export async function engineHolds(input: {
  infraDir: string;
  candidateImages: Readonly<Record<string, string>>;
  run: DockerRunner;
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
    const imageMajor = await readImagePostgresMajor(candidate, input.run);
    if (imageMajor === null) continue;
    if ((await readImagePostgresMajor(before.image, input.run)) === imageMajor) continue;
    const found = new Set<number>();
    for (const volumeName of before.volumes) {
      if (!(await volumeExists(volumeName, input.run))) continue;
      // The candidate image is present: its configuration was just read.
      for (const major of await readVolumePostgresMajors({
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
