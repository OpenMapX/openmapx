/**
 * Whether a release image on the host is the one a checked release pins for
 * this host: Docker recorded the pinned reference among the image's
 * repository digests, and the image was built for the host's platform. A
 * multi-platform image cached for another platform, or an image Docker finds
 * by the digest alone, is not the release's. The operations agent applies
 * the same rule before an update (`configuration-release-images.ts` in the
 * agent), except that it also accepts the platform manifest's own digest,
 * which only a registry inspection names.
 */
import { configurationReleasePlatformSchema } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import { z } from "zod";
import { helperDocker } from "../release-helper/render";
import { imagePullEnvironment, imagePullRunner } from "./image-acquisition";

/** What `docker image inspect` reports of an image: its id, repository digests and platform. */
export interface ObservedImage {
  id: string;
  repoDigests: readonly string[];
  os: string;
  architecture: string;
  variant: string | null;
}

const IMAGE_OUTPUT_BYTES = 64 * 1024;
/** How long one release image's pull may take, as long as one of a generation's images. */
const RELEASE_IMAGE_PULL_MS = 30 * 60_000;
const inspectedImageSchema = z.object({
  Id: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  RepoDigests: z.array(z.string().max(512)).max(256).nullable(),
  Os: z.string().max(32),
  Architecture: z.string().max(32),
  Variant: z.string().max(32).nullish(),
});

/** The host's release platform, `linux/amd64` or `linux/arm64`, as Docker reports it. */
export async function dockerReleasePlatform(): Promise<string> {
  const observed = (
    await helperDocker(["info", "--format", "{{.OSType}}/{{.Architecture}}"])
  ).trim();
  return configurationReleasePlatformSchema.parse(
    observed === "linux/x86_64"
      ? "linux/amd64"
      : observed === "linux/aarch64"
        ? "linux/arm64"
        : observed,
  );
}

/** The image `reference` names on the host, or null when Docker reports none. */
export async function inspectReleaseImage(reference: string): Promise<ObservedImage | null> {
  let output: string;
  try {
    output = await helperDocker(["image", "inspect", "--format", "{{json .}}", reference]);
  } catch {
    return null;
  }
  if (Buffer.byteLength(output) > IMAGE_OUTPUT_BYTES)
    throw new Error(`Docker described the image ${reference} at more than 64 KiB`);
  const image = inspectedImageSchema.parse(JSON.parse(output));
  return {
    id: image.Id,
    repoDigests: image.RepoDigests ?? [],
    os: image.Os,
    architecture: image.Architecture,
    variant: image.Variant || null,
  };
}

/**
 * Why `observed` is not the image `reference` pins for `platform`, or null
 * when it is. On arm64 the `v8` variant is the platform itself; any other
 * variant is another platform.
 */
export function releaseImageMismatch(
  reference: string,
  observed: ObservedImage | null,
  platform: string,
): string | null {
  if (observed === null) return "it is not on the host";
  const [os, architecture] = platform.split("/");
  if (
    observed.os !== os ||
    observed.architecture !== architecture ||
    (observed.variant !== null && !(architecture === "arm64" && observed.variant === "v8"))
  )
    return `it was built for ${[observed.os, observed.architecture, observed.variant].filter(Boolean).join("/")}, not this host's ${platform}`;
  if (!observed.repoDigests.includes(reference))
    return "Docker did not record it as pulled by that reference";
  return null;
}

/**
 * Pulls a release image by its digest for `platform`, with the host's
 * configuration, even when the host has an image by that reference: one
 * cached for another platform is then replaced. Docker verifies the content
 * against the digest.
 */
export async function pullReleaseImageFor(
  reference: string,
  platform: string,
  signal: AbortSignal,
): Promise<void> {
  await services.pullImage(reference, "host", {
    run: (args, options) =>
      imagePullRunner(args, { ...options, timeoutMs: options.timeoutMs ?? RELEASE_IMAGE_PULL_MS }),
    infraDir: "",
    env: imagePullEnvironment(),
    platform,
    signal,
  });
}

/** Shared by a new update and by recovery of a previously checked generation. */
export interface ReleaseImageDeps {
  releasePlatform(): Promise<string>;
  inspectImage(reference: string): Promise<ObservedImage | null>;
  pullReleaseImage(reference: string, platform: string, signal: AbortSignal): Promise<void>;
  print(line: string): void;
}

export const releaseImageOps = {
  releasePlatform: dockerReleasePlatform,
  inspectImage: inspectReleaseImage,
  pullReleaseImage: pullReleaseImageFor,
};

export async function releaseImageMismatchOf(
  reference: string,
  platform: string,
  deps: ReleaseImageDeps,
): Promise<string | null> {
  try {
    return releaseImageMismatch(reference, await deps.inspectImage(reference), platform);
  } catch (error) {
    return `Docker could not describe it: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** Only for digests from the verified release manifest. Other images must go
 * through the per-service credential policy in image-acquisition. */
export async function ensureReleaseImage(
  reference: string,
  platform: string,
  signal: AbortSignal,
  deps: ReleaseImageDeps,
): Promise<string | null> {
  signal.throwIfAborted();
  if ((await releaseImageMismatchOf(reference, platform, deps)) === null) return null;
  signal.throwIfAborted();
  deps.print(`Pulling ${reference}`);
  await deps.pullReleaseImage(reference, platform, signal);
  signal.throwIfAborted();
  return releaseImageMismatchOf(reference, platform, deps);
}
