import { randomUUID } from "node:crypto";
import {
  type FilesystemId,
  type FilesystemStatus,
  filesystemFor,
  storageLevel,
  storageThresholds,
} from "@openmapx/core/storage";
import { UpdateOpenConflict, UpdateOpenUnknown } from "./open-update-guard";
import { createApiOpsClient, createDurableOpsKey, executeAndWait } from "./ops-client";
import { readReleaseStatus } from "./release-status";
import { readStorageStatus } from "./storage-status";

export type UpdatePreflightRefusal = {
  code: "update_open" | "storage_unavailable" | "storage_critical" | "docker_space";
  message: string;
};

/** The filesystems an update writes to: images, the database and the host state. */
const UPDATE_FILESYSTEMS = ["docker", "data", "state"] as const satisfies FilesystemId[];
const RELEASE_INSPECT_TIMEOUT_MS = 30_000;
const DOCKER_NOT_MEASURED =
  "The docker filesystem was not measured; the image-size check was skipped.";

function formatBytes(bytes: number): string {
  const units = ["kB", "MB", "GB", "TB", "PB"];
  if (bytes < 1000) return `${bytes} B`;
  let value = bytes,
    unit = "B";
  for (const next of units) {
    if (value < 1000) break;
    value /= 1000;
    unit = next;
  }
  return `${value.toFixed(1)} ${unit}`;
}

/** A critical filesystem's free and total bytes, and its inodes when they are short. */
function describeCritical(filesystem: FilesystemStatus): string {
  const bytes = `${filesystem.id} has ${formatBytes(filesystem.freeBytes)} free of ${formatBytes(filesystem.totalBytes)}`;
  const { criticalFreeInodes } = storageThresholds(filesystem);
  const { freeInodes, totalInodes } = filesystem;
  if (
    criticalFreeInodes === null ||
    freeInodes === null ||
    totalInodes === null ||
    freeInodes >= criticalFreeInodes
  )
    return bytes;
  return `${bytes} and ${freeInodes.toLocaleString("en-US")} of ${totalInodes.toLocaleString("en-US")} inodes free`;
}

/** The size of the running release's images as the agent measured it; null when unknown. */
async function currentImagesBytes(): Promise<number | null> {
  try {
    const inspected = await executeAndWait(
      createApiOpsClient(),
      { kind: "release.inspect" },
      createDurableOpsKey("admin.update.preflight.inspect", randomUUID()),
      { signal: AbortSignal.timeout(RELEASE_INSPECT_TIMEOUT_MS) },
    );
    return inspected.currentImagesBytes ?? null;
  } catch {
    return null;
  }
}

/**
 * Admits an update only when no update is open and the host has room for it:
 * storage must be readable, none of `docker`, `data` and `state` may be
 * critically full, and `docker` needs twice the running release's image size
 * free. Only when `docker` was not measured is the image-size rule skipped, and
 * `log` says so for the job's log; an unreadable image size refuses.
 */
export async function updatePreflight(): Promise<{
  refusal: UpdatePreflightRefusal | null;
  log: string[];
}> {
  const log: string[] = [];
  const release = await readReleaseStatus();
  if ("unavailable" in release || (release.open && !release.update))
    return { refusal: { code: "update_open", message: new UpdateOpenUnknown().message }, log };
  if (release.open && release.update)
    return {
      refusal: {
        code: "update_open",
        message: new UpdateOpenConflict(
          release.update.updateId,
          release.update.from.releaseId,
          release.update.to.releaseId,
        ).message,
      },
      log,
    };
  const status = await readStorageStatus();
  if ("unavailable" in status)
    return {
      refusal: {
        code: "storage_unavailable",
        message: `The update was refused: the host's free space could not be read (${status.unavailable}).`,
      },
      log,
    };
  const critical = new Set<FilesystemStatus>();
  for (const id of UPDATE_FILESYSTEMS) {
    const filesystem = filesystemFor(status, id);
    if (filesystem && storageLevel(filesystem) === "critical") critical.add(filesystem);
  }
  if (critical.size > 0)
    return {
      refusal: {
        code: "storage_critical",
        message: `The update was refused: too little free space. ${[...critical]
          .map(describeCritical)
          .join("; ")}.`,
      },
      log,
    };
  const docker = filesystemFor(status, "docker");
  if (!docker) {
    log.push(DOCKER_NOT_MEASURED);
    return { refusal: null, log };
  }
  const imagesBytes = await currentImagesBytes();
  if (imagesBytes === null)
    return {
      refusal: {
        code: "docker_space",
        message:
          "The update was refused: the size of the running release's images could not be read; try again.",
      },
      log,
    };
  const needed = 2 * imagesBytes;
  if (docker.freeBytes < needed)
    return {
      refusal: {
        code: "docker_space",
        message: `The update was refused: the docker filesystem has ${formatBytes(docker.freeBytes)} free and needs ${formatBytes(needed)}, twice the size of the running release's images.`,
      },
      log,
    };
  return { refusal: null, log };
}
