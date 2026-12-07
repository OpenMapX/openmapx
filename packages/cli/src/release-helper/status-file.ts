/**
 * `infra/docker/state/web/update-status.json`: the public status the web app
 * shows while the API is down. The web service mounts the directory
 * read-only, so it and the file are readable by every user.
 */
import { chmodSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  encodeReleaseRecord,
  type ReleaseOutcome,
  type UpdateStatusFile,
  updateStatusFileSchema,
} from "@openmapx/core/ops";
import { atomicWrite } from "@openmapx/core/release-files";
import type { HelperClock } from "./attempt";

export function updateStatusPath(infraDir: string): string {
  return join(infraDir, "state", "web", "update-status.json");
}

/**
 * Writes the status atomically with only the fields this release knows: the
 * directory 0755 and the file 0644, whatever the umask, the file's mode set
 * before it replaces the previous one.
 */
export function writeUpdateStatus(
  infraDir: string,
  status: Omit<UpdateStatusFile, "version" | "updatedAt">,
  clock: HelperClock,
): void {
  const path = updateStatusPath(infraDir);
  mkdirSync(dirname(path), { recursive: true });
  chmodSync(dirname(path), 0o755);
  const contents = encodeReleaseRecord(updateStatusFileSchema, {
    ...status,
    version: 1,
    updatedAt: new Date(clock.now()).toISOString(),
  });
  atomicWrite(path, contents, 0o644);
}

/** The status after a terminal outcome: release N or N+1 runs normally, or an administrator must act. */
export function terminalUpdateState(outcome: ReleaseOutcome): UpdateStatusFile["state"] {
  return outcome === "partial" || outcome === "unknown" ? "failed" : "none";
}
