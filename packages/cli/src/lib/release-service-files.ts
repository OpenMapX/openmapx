import { services as coreServices } from "@openmapx/core/server";
import { execa } from "execa";
import { ensureHostImages } from "./image-acquisition";

/** A release's service files, as its operations-agent image embeds them. */
export interface SelectedReleaseServiceFiles {
  files: coreServices.ReleaseServiceFiles;
  release: string;
  image: string;
  /** The source revision the image was built from, from its OCI label. */
  revision: string | null;
}

/** What the release image's fixed CLI prints them with. */
export const RELEASE_FILES_COMMAND = ["node", "dist/cli.mjs", "compose", "release-files"];

/**
 * The service files a host render uses: those of `release`, the release the
 * render pins, read from its pinned operations-agent image (the host CLI runs
 * the checkout's code, which is not the release). `null` when this process
 * is the release's own CLI, or under `OPENMAPX_RELEASE=local`, where the
 * checkout's files apply; `"none"` when no release is pinned.
 */
export async function selectedReleaseServiceFiles(
  release: coreServices.ReleaseManifest | null,
): Promise<SelectedReleaseServiceFiles | "none" | null> {
  if (coreServices.readEmbeddedReleaseServiceFiles()) return null;
  if (coreServices.releaseChannel().kind === "disabled") return null;
  if (release === null) return "none";
  const image = release.images["ops-agent"];
  const unreadable = (reason: string) =>
    new Error(
      `The selected release's service files could not be read from its operations-agent image ${image}: ${reason}. Render uses the release's files, so it stops here.`,
    );
  try {
    await ensureHostImages([image]);
  } catch (error) {
    throw unreadable((error as Error).message);
  }
  const run = await execa(
    "docker",
    [
      "run",
      coreServices.NO_PULL_FLAG,
      "--rm",
      "--network",
      "none",
      "--read-only",
      image,
      ...RELEASE_FILES_COMMAND,
    ],
    { reject: false, timeout: 300_000, maxBuffer: 64 * 1024 * 1024 },
  );
  if (run.exitCode !== 0) {
    throw unreadable(
      String(run.stderr ?? "")
        .trim()
        .split("\n")
        .slice(-1)[0] || `exit ${run.exitCode}`,
    );
  }
  let files: coreServices.ReleaseServiceFiles;
  try {
    files = coreServices.parseReleaseServiceFiles(String(run.stdout ?? ""));
  } catch (error) {
    throw unreadable((error as Error).message);
  }
  const inspected = await execa(
    "docker",
    [
      "image",
      "inspect",
      "--format",
      '{{index .Config.Labels "org.opencontainers.image.revision"}}',
      image,
    ],
    { reject: false, timeout: 30_000 },
  );
  const revision = String(inspected.stdout ?? "").trim();
  return {
    files,
    release: release.release,
    image,
    revision: inspected.exitCode === 0 && /^[a-f0-9]{40}$/.test(revision) ? revision : null,
  };
}
