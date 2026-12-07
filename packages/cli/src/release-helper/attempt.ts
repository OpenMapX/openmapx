/** The attempt a launcher wrote for this helper, read as interface version 1. */
import { basename, dirname, join } from "node:path";
import {
  type ReleaseAttemptRecord,
  type ReleasePlanAttempt,
  type ReleaseUpdateRecord,
  releaseAttemptRecordSchema,
  releasePlanAttemptSchema,
  releaseUpdateRecordSchema,
} from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";

export type LoadedAttempt =
  | { kind: "plan"; attempt: ReleasePlanAttempt }
  | { kind: "update"; attempt: ReleaseAttemptRecord; update: ReleaseUpdateRecord };

const ATTEMPT_FILE = /^attempt-[1-9][0-9]{0,5}\.json$/;

/**
 * Reads `plans/<canonical hex>/attempt.json` or `<updateId>/attempt-<n>.json`
 * with the `update.json` beside it. Throws on a missing, unreadable or invalid
 * file, on an interface version this release does not speak, and on an
 * attempt that is not where its own contents say it belongs.
 */
export function loadAttempt(path: string): LoadedAttempt {
  const name = basename(path);
  if (name === "attempt.json") {
    const attempt = releasePlanAttemptSchema.parse(coreServices.readReleaseRecord(path));
    if (basename(dirname(path)) !== attempt.to.manifestDigest.slice("sha256:".length))
      throw new Error("The plan attempt is not in its candidate's directory");
    return { kind: "plan", attempt };
  }
  if (!ATTEMPT_FILE.test(name)) throw new Error("Not a release helper attempt file");
  const attempt = releaseAttemptRecordSchema.parse(coreServices.readReleaseRecord(path));
  const update = releaseUpdateRecordSchema.parse(
    coreServices.readReleaseRecord(join(dirname(path), "update.json")),
  );
  if (attempt.updateId !== update.updateId || basename(dirname(path)) !== update.updateId)
    throw new Error("The attempt names another update");
  if (attempt.version !== update.version)
    throw new Error("The attempt and its update use different interface versions");
  return { kind: "update", attempt, update };
}
