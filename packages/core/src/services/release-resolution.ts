/**
 * Resolving a release selector to its manifest: the manifest image is pulled,
 * its registry digest read from the pull, the manifest copied out of the image
 * by its local id, parsed and checked against the selection. The agent and the
 * host CLI both resolve this way; each keeps its own cache and check record.
 */
import { execFile } from "node:child_process";
import { closeSync, constants, fstatSync, mkdtempSync, openSync, readSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { ensureImages, NO_PULL_FLAG, type PullRunner, pullImage } from "./image-pull";
import {
  isMissingReleaseManifestOutput,
  normalizeReleaseSelection,
  parseReleaseManifest,
  RELEASE_MANIFEST_CONTAINER_PATH,
  ReleaseChannelDisabledError,
  type ReleaseManifest,
  releaseDigestFromPull,
  releaseManifestDigest,
  StableReleaseUnpublishedError,
  validateResolvedSelection,
} from "./release-manifest";

const MAX_RELEASE_MANIFEST_BYTES = 32 * 1024;
const MAX_DOCKER_OUTPUT_BYTES = 1024 * 1024;
const DOCKER_TIMEOUT_MS = 10 * 60_000;

/**
 * Runs `docker <args>` and resolves with its output; rejects when the command
 * fails. A failed pull's rejection carries the daemon's answer as `stderr` on
 * the error or one of its causes, which tells a missing manifest apart.
 */
export type ReleaseResolutionDocker = (
  args: readonly string[],
) => Promise<{ stdout: string; stderr?: string }>;

export interface ResolvedReleaseManifest {
  manifest: ReleaseManifest;
  /** `"sha256:" + releaseManifestDigest(manifest)`. */
  manifestDigest: string;
  /** The registry digest of the manifest image, `sha256:` prefixed. */
  ociDigest: string;
}

function defaultDocker(signal: AbortSignal | undefined): ReleaseResolutionDocker {
  return async (args) => {
    const run = promisify(execFile);
    try {
      const { stdout, stderr } = await run("docker", [...args], {
        encoding: "utf8",
        maxBuffer: MAX_DOCKER_OUTPUT_BYTES,
        timeout: DOCKER_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
      });
      return { stdout, stderr };
    } catch (error) {
      const stderr = (error as { stderr?: unknown }).stderr;
      throw Object.assign(new Error(`docker ${args[0]} failed`, { cause: error }), {
        stderr: typeof stderr === "string" ? stderr : "",
      });
    }
  };
}

/** The messages and `stderr` of an error and its causes. */
function errorText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    if (current instanceof Error) {
      parts.push(current.message);
      const stderr = (current as { stderr?: unknown }).stderr;
      if (typeof stderr === "string") parts.push(stderr);
      current = current.cause;
    } else {
      if (typeof current === "string") parts.push(current);
      break;
    }
  }
  return parts.join("\n");
}

/** Reads only the copied file inside our private temporary directory, within its bound. */
function readCopiedManifest(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (
      !before.isFile() ||
      before.nlink !== 1 ||
      before.size < 1 ||
      before.size > MAX_RELEASE_MANIFEST_BYTES
    )
      throw Error("Release manifest exceeds its file bound");
    const bytes = Buffer.alloc(before.size);
    let used = 0;
    while (used < bytes.length) {
      const count = readSync(fd, bytes, used, bytes.length - used, null);
      if (!count) throw Error("Release manifest changed while reading");
      used += count;
    }
    const after = fstatSync(fd);
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    )
      throw Error("Release manifest changed while reading");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } finally {
    closeSync(fd);
  }
}

/**
 * The manifest `selector` names in `repository` (the default repository when
 * none is given): `"sha256:<registry digest>"`, a version, or a channel. A
 * `stable` channel the registry has no manifest for refuses with
 * {@link StableReleaseUnpublishedError}; it never falls back to another channel.
 */
export async function resolveReleaseManifest(
  selector: string,
  options: { repository?: string; signal?: AbortSignal; docker?: ReleaseResolutionDocker } = {},
): Promise<ResolvedReleaseManifest> {
  const selection = normalizeReleaseSelection(selector, options.repository);
  if (selection.kind === "local") throw new ReleaseChannelDisabledError();
  const docker = options.docker ?? defaultDocker(options.signal);
  let pulled = { stdout: "", stderr: "" };
  let pullFailure: unknown;
  const run: PullRunner = async (args) => {
    try {
      const result = await docker(args);
      if (args[1] === "pull") pulled = { stdout: result.stdout, stderr: result.stderr ?? "" };
      return { exitCode: 0, stderr: result.stderr ?? "" };
    } catch (error) {
      options.signal?.throwIfAborted();
      pullFailure = error;
      const stderr = (error as { stderr?: unknown })?.stderr;
      return { exitCode: 1, stderr: typeof stderr === "string" ? stderr : errorText(error) };
    }
  };
  const pullOptions = { run, infraDir: "", env: process.env, signal: options.signal };
  try {
    await pullImage(selection.manifestImage, "host", pullOptions);
  } catch (error) {
    if (
      selection.kind === "stable" &&
      isMissingReleaseManifestOutput(errorText(pullFailure ?? error))
    )
      throw new StableReleaseUnpublishedError({ cause: error });
    throw error;
  }
  const ociDigest = releaseDigestFromPull(`${pulled.stdout}\n${pulled.stderr}`);
  const imageId = (
    await docker([
      "image",
      "inspect",
      "--format",
      "{{.Id}}",
      `${selection.manifestRepository}@${ociDigest}`,
    ])
  ).stdout.trim();
  if (!/^sha256:[a-f0-9]{64}$/.test(imageId))
    throw new Error("Docker returned an invalid release-manifest image id");
  await ensureImages([{ image: imageId, credentials: "host" }], pullOptions);
  const containerId = (await docker(["create", NO_PULL_FLAG, imageId, "true"])).stdout.trim();
  if (!/^[a-f0-9]{64}$/.test(containerId))
    throw new Error("Docker returned an invalid release-manifest container id");
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "openmapx-release-"));
  const copied = join(temporaryDirectory, "release-manifest.json");
  try {
    await docker(["cp", `${containerId}:${RELEASE_MANIFEST_CONTAINER_PATH}`, copied]);
    const manifest = parseReleaseManifest(readCopiedManifest(copied), selection.imagePrefix);
    if (manifest.images.cli.includes("/ops-agent@"))
      throw new Error(
        "Select a release with a dedicated CLI image. To restore an older backup, use the launcher from the release that created the backup, then update the restored instance.",
      );
    validateResolvedSelection(selection, manifest, ociDigest);
    return { manifest, manifestDigest: `sha256:${releaseManifestDigest(manifest)}`, ociDigest };
  } finally {
    await docker(["rm", "-f", containerId]).catch(() => undefined);
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}
