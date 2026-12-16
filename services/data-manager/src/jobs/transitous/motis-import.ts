import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifyCandidateManifestAsync } from "./candidate.js";
import { IMPORT_MARKER_FILE } from "./internal.js";
import { STAGING_CONTAINER as STAGING_CONTAINER_NAME } from "./motis-containers.js";
import { assertTransitForward, preserveTransitPending, serveTransitSlot } from "./owned-ops.js";
import { inactiveSlot } from "./slot-state.js";
import type { StageFn, StageResult } from "./types.js";

/**
 * Start a fresh MOTIS import of the candidate in the inactive slot.
 *
 * Pointing the `staging` alias at the slot, with a new request id, makes the
 * staging container's wrapper stop whatever it ran, then run
 * `/motis import && /motis server` there (services/motis/scripts/
 * openmapx-serve.sh). Nothing else writes the slot's `data/` meanwhile.
 *
 * This stage returns once the wrapper reports that it started the import for
 * this request; the motis-health stage waits until it serves. When the
 * wrapper does not confirm, the stage fails with a short message.
 */
export const run: StageFn = async (ctx) => {
  const startedAt = ctx.now();
  const start = Date.now();

  try {
    // Pre-flight: the staging data dir is expected to have been populated with
    // GTFS archives and a generated config.yml by upstream stages. If it isn't,
    // there's nothing meaningful to import — skip with a clear message rather
    // than failing.
    if (!existsSync(ctx.motisStagingDataDir)) {
      return {
        stage: "motis-import",
        status: "skipped",
        startedAt,
        finishedAt: ctx.now(),
        durationMs: Date.now() - start,
        message: `staging data dir ${ctx.motisStagingDataDir} does not exist`,
      } satisfies StageResult;
    }
    const expectedConfig = join(ctx.motisStagingDataDir, "config.yml");
    if (!existsSync(expectedConfig)) {
      return {
        stage: "motis-import",
        status: "skipped",
        startedAt,
        finishedAt: ctx.now(),
        durationMs: Date.now() - start,
        message: `staging config not generated at ${expectedConfig}`,
      } satisfies StageResult;
    }
    const manifest = await verifyCandidateManifestAsync(ctx.motisStagingDataDir, ctx.abortSignal);

    ctx.state.stagingStarted = true;
    try {
      const started = await serveTransitSlot(ctx, "staging", inactiveSlot(ctx.slotLayout), {
        until: "acted",
      });
      ctx.state.stagingRequest = started.request;
    } catch (error) {
      preserveTransitPending(ctx, error);
      const err = error as Error;
      return {
        stage: "motis-import",
        status: "failed",
        startedAt,
        finishedAt: ctx.now(),
        durationMs: Date.now() - start,
        message: `${STAGING_CONTAINER_NAME} did not start the import (is it in the service selection and running?): ${err.message}`,
        error: { message: err.message, stack: err.stack },
      } satisfies StageResult;
    }
    const action = "started" as const;

    const durationMs = Date.now() - start;
    const finishedAt = ctx.now();
    // Drop a small marker file the promote stage uses as the strong signal
    // that this pipeline run triggered an import of this staging volume.
    // Best-effort: if the write fails (read-only mount, race with restart) we
    // still return ok and let promote fall through to its MOTIS-file sentinel.
    try {
      await assertTransitForward(ctx);
      writeFileSync(
        join(ctx.motisStagingDataDir, IMPORT_MARKER_FILE),
        `${JSON.stringify(
          {
            finishedAt,
            action,
            container: STAGING_CONTAINER_NAME,
            candidateEpoch: manifest.epoch,
            configHash: manifest.artifacts.config.sha256,
          },
          null,
          2,
        )}\n`,
        "utf-8",
      );
    } catch {
      /* non-fatal */
    }
    return {
      stage: "motis-import",
      status: "succeeded",
      startedAt,
      finishedAt,
      durationMs,
      message: `${STAGING_CONTAINER_NAME} started the import of slot ${inactiveSlot(ctx.slotLayout)}`,
      artifacts: {
        action,
        container: STAGING_CONTAINER_NAME,
        candidateEpoch: manifest.epoch,
        configHash: manifest.artifacts.config.sha256,
      },
    } satisfies StageResult;
  } catch (error) {
    preserveTransitPending(ctx, error);
    const err = error as Error;
    return {
      stage: "motis-import",
      status: "failed",
      startedAt,
      finishedAt: ctx.now(),
      durationMs: Date.now() - start,
      message: err.message,
      error: { message: err.message, stack: err.stack },
    } satisfies StageResult;
  }
};
