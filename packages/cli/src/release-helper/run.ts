/**
 * The release helper (interface version 1), run from a candidate's
 * operations-agent image by the installed release. Its root filesystem is
 * read-only and the launcher passes no Docker configuration, so Docker's
 * client state goes to the container's `/tmp`.
 *
 * Exit codes: 0 once it wrote its terminal outcome (`plan.json` in plan
 * mode), 2 for a missing or invalid attempt or an interface version this
 * release does not speak (nothing written), 1 otherwise.
 */
import { dirname, isAbsolute, join } from "node:path";
import { services as coreServices } from "@openmapx/core/server";
import { runApplyMode } from "./apply";
import { type LoadedAttempt, loadAttempt } from "./attempt";
import { runPlanMode } from "./plan";
import { runResolveMode } from "./resolve";

const MESSAGE_LENGTH = 512;

function failureLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return (message.split(/\r?\n/).find((line) => line.trim()) ?? "failed").slice(0, MESSAGE_LENGTH);
}

export async function runReleaseHelper(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  process.env.DOCKER_CONFIG = "/tmp/docker";
  process.env.HOME = "/tmp";
  const rootDir = env.OPENMAPX_ROOT_DIR ?? "";
  const attemptFile = env.OPENMAPX_RELEASE_HELPER_ATTEMPT ?? "";
  if (!isAbsolute(rootDir) || !isAbsolute(attemptFile)) return 2;
  // The instance directory has no checkout to find it by.
  process.env.OPENMAPX_ROOT_DIR = rootDir;
  const infraDir = join(rootDir, "infra", "docker");
  let loaded: LoadedAttempt;
  try {
    loaded = loadAttempt(attemptFile);
    if (
      loaded.kind === "plan" &&
      attemptFile !==
        join(
          coreServices.releasePlanDirectory(infraDir, loaded.attempt.to.manifestDigest),
          "attempt.json",
        )
    )
      return 2;
    if (
      loaded.kind === "update" &&
      dirname(attemptFile) !== coreServices.releaseUpdateDirectory(infraDir, loaded.update.updateId)
    )
      return 2;
  } catch {
    return 2;
  }
  try {
    if (loaded.kind === "plan") {
      await runPlanMode({ rootDir, attempt: loaded.attempt });
      return 0;
    }
    const mode = loaded.attempt.mode;
    if (mode === "apply" || mode === "resolve") {
      // `docker stop` cancels forward work; restoring and the outcome still follow.
      const cancel = new AbortController();
      const stop = () => cancel.abort();
      process.once("SIGTERM", stop);
      try {
        await (mode === "apply" ? runApplyMode : runResolveMode)({
          rootDir,
          attempt: loaded.attempt,
          update: loaded.update,
          signal: cancel.signal,
        });
      } finally {
        process.off("SIGTERM", stop);
      }
      return 0;
    }
    process.stderr.write(`release_helper_failed: mode ${loaded.attempt.mode} is not available\n`);
    return 1;
  } catch (error) {
    process.stderr.write(`release_helper_failed: ${failureLine(error)}\n`);
    return 1;
  }
}
