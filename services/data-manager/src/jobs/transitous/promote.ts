import { existsSync } from "node:fs";
import { join } from "node:path";
import { type MotisCandidateManifest, verifyCandidateManifestAsync } from "./candidate.js";
import { recordPromotedSources, removeUnpromotedFeeds } from "./feed-state-writer.js";
import { runFunctionalProbes, verifyCapabilitySnapshot } from "./functional-probes.js";
import { IMPORT_MARKER_FILE } from "./internal.js";
import { healthUrl } from "./motis-endpoints.js";
import { parseIntEnv, pollUntilHealthy } from "./motis-probe.js";
import {
  assertTransitForward,
  preserveTransitPending,
  publishTransitChange,
  serveTransitSlot,
  stopTransitStaging,
} from "./owned-ops.js";
import { commitProxyTransaction } from "./proxy-transaction.js";
import { commitMotisSlotActivation, inactiveSlot, type MotisSlot } from "./slot-state.js";
import { readTransitSourceManifest, TRANSIT_SOURCE_MANIFEST_FILENAME } from "./source-manifest.js";
import type { JobContext, StageFn, StageResult } from "./types.js";

const PRIMARY_URL = process.env.MOTIS_URL ?? "http://localhost:8081";
const STAGING_URL = process.env.MOTIS_STAGING_URL ?? "http://localhost:8082";

const SMOKE_BUDGET_MS = 30_000;

// How long to wait for the primary to come back healthy after the swap.
// The primary loads the promoted dataset before it binds its
// server — for a real region (e.g. Germany) that's several minutes, and a
// route_shapes-augmented dataset is larger still, so a tight budget false-times-
// out and triggers an unnecessary rollback of a good build. 60 min; the check
// exits as soon as the primary is healthy, so a fast load isn't penalised.
// Override with MOTIS_PROMOTE_RESTART_TIMEOUT_MS.
const RESTART_BUDGET_MS = parseIntEnv("MOTIS_PROMOTE_RESTART_TIMEOUT_MS", 60 * 60 * 1000);
const RESTART_POLL_INTERVAL_MS = parseIntEnv("MOTIS_PROMOTE_RESTART_POLL_INTERVAL_MS", 5_000);

/**
 * Artifacts MOTIS writes into the working dir's `data/` subdir during a
 * successful import (verified against a live MOTIS 2.x dataset: `data/tt.bin`
 * is the compiled timetable, `data/meta` the import metadata, `data/osr`/`data/adr`
 * the street-routing + address indexes). Used only as a fallback when the
 * data-manager-written {@link IMPORT_MARKER_FILE} is absent (e.g. an operator
 * hand-populated staging from an out-of-band MOTIS run).
 */
const STAGING_SENTINEL_FILES = ["data/tt.bin", "data/meta", "data/osr", "data/adr"];

/**
 * `config.yml` is written by the gen-full-config stage and is the one
 * artifact we can rely on every successful run producing. Used as the
 * outer guard before we look for any import marker.
 */
const STAGING_CONFIG_FILE = "config.yml";

/**
 * Decide whether `dir` looks like a freshly-finished MOTIS import worth
 * promoting. Three gates, in priority order:
 *
 *   1. `config.yml` must exist. Without the gen-full-config artifact
 *      there is no defined target for `motis import` and the rest of the
 *      checks are moot.
 *   2. EITHER the data-manager-written {@link IMPORT_MARKER_FILE} is
 *      present (proves the motis-import stage completed in this pipeline
 *      run), OR
 *   3. at least one of the {@link STAGING_SENTINEL_FILES} is present
 *      (fallback for operators who hand-imported MOTIS out-of-band).
 *
 * The previous implementation degraded to a tautological "directory
 * non-empty" check, which let a partially-written staging volume pass
 * the gate. We deliberately do NOT keep that fallback — empty or junk-
 * filled staging dirs should fail closed.
 */
function isImportShaped(dir: string): boolean {
  if (!existsSync(dir)) return false;
  try {
    if (!existsSync(join(dir, STAGING_CONFIG_FILE))) return false;
    if (existsSync(join(dir, IMPORT_MARKER_FILE))) return true;
    return STAGING_SENTINEL_FILES.some((name) => existsSync(join(dir, name)));
  } catch {
    return false;
  }
}

/** Reject a candidate that reuses the active dataset epoch the slot record holds. */
function assertCandidateEpochIsNew(ctx: JobContext, candidateEpoch: string): void {
  if (ctx.slotLayout.record.datasetEpoch === candidateEpoch)
    throw new Error(`Candidate epoch ${candidateEpoch} duplicates the active dataset epoch`);
}

async function waitForPrimaryHealthy(deadline: number): Promise<string | null> {
  // Gate on /api/v1/health, NOT /map/initial. MOTIS binds its HTTP server (so
  // /map/initial answers 200) as soon as it starts, but /health returns HTTP 400
  // until the timetable finishes loading. Polling /map/initial let the gate pass
  // prematurely, after which the terminal smoke `health` probe hit a 400 and
  // rolled back a good build. This mirrors the staging readiness poll in
  // motis-health, which gates on the same endpoint.
  const fail = await pollUntilHealthy(healthUrl(PRIMARY_URL), deadline, {
    intervalMs: RESTART_POLL_INTERVAL_MS,
  });
  if (!fail) return null;
  return `primary MOTIS at ${healthUrl(PRIMARY_URL)} did not become healthy within ${RESTART_BUDGET_MS}ms (${fail.reason})`;
}

/**
 * Activates the candidate in the inactive slot. The staging container stops
 * first, so no second server runs on the candidate. Then `live` names the
 * candidate and the primary's wrapper stops the old server before it starts
 * one there; health counts only once its serving file names the candidate.
 * A candidate that does not serve, fails its probes or whose feed-proxy
 * routes cannot be committed is rolled back: `live` names the previous slot
 * again. The slot record changes last, so an interrupted swap recovers to the
 * recorded slot when the next transit job opens the layout.
 */
async function promoteTwoSlot(
  ctx: JobContext,
  manifest: MotisCandidateManifest,
  startedAt: string,
  start: number,
  smokeTestDurationMs: number,
): Promise<StageResult> {
  const layout = ctx.slotLayout;
  const previous = layout.record.activeSlot;
  const candidate = inactiveSlot(layout);
  const failed = (message: string, rollbackError: string | null): StageResult => ({
    stage: "promote",
    status: "failed",
    startedAt,
    finishedAt: ctx.now(),
    durationMs: Date.now() - start,
    message: `${message}; rollback ${rollbackError ?? "ok"}`,
    artifacts: { rollback: rollbackError === null, activeSlot: previous, candidateSlot: candidate },
  });
  const rollback = async (): Promise<string | null> => {
    try {
      await assertTransitForward(ctx);
      await serveTransitSlot(ctx, "live", previous, {
        until: "serving",
        budgetMs: RESTART_BUDGET_MS,
      });
      return null;
    } catch (error) {
      preserveTransitPending(ctx, error);
      return (error as Error).message;
    }
  };

  await stopTransitStaging(ctx);
  const restartStart = Date.now();
  try {
    await serveTransitSlot(ctx, "live", candidate, {
      until: "serving",
      budgetMs: RESTART_BUDGET_MS,
    });
  } catch (error) {
    preserveTransitPending(ctx, error);
    return failed(
      `slot ${candidate} did not start serving: ${(error as Error).message}`,
      await rollback(),
    );
  }
  const healthError = await waitForPrimaryHealthy(restartStart + RESTART_BUDGET_MS);
  const primaryReport = healthError
    ? null
    : await runFunctionalProbes(PRIMARY_URL, manifest, Date.now() + SMOKE_BUDGET_MS);
  if (healthError || !primaryReport?.ok)
    return failed(
      healthError ??
        `post-activation probe "${primaryReport?.failure?.name}" failed: ${primaryReport?.failure?.evidence}`,
      await rollback(),
    );
  try {
    await commitProxyTransaction(ctx);
  } catch (error) {
    preserveTransitPending(ctx, error);
    return failed((error as Error).message, await rollback());
  }
  const record = await publishTransitChange(ctx, () =>
    commitMotisSlotActivation(layout, {
      activeSlot: candidate as MotisSlot,
      datasetEpoch: manifest.epoch,
      manifestHash: manifest.artifacts.config.sha256,
      activatedAt: ctx.now(),
    }),
  );
  return {
    stage: "promote",
    status: "succeeded",
    startedAt,
    finishedAt: ctx.now(),
    durationMs: Date.now() - start,
    message: `activated MOTIS slot ${candidate} behind stable live alias`,
    artifacts: {
      activeSlot: candidate,
      previousHealthySlot: previous,
      activeEpoch: manifest.epoch,
      configHash: manifest.artifacts.config.sha256,
      licenseHash: manifest.artifacts.license.sha256,
      restartDurationMs: Date.now() - restartStart,
      smokeTestDurationMs,
      rollback: false,
      slotRecord: record,
      probes: primaryReport.outcomes,
    },
  };
}

/**
 * Promote the candidate in the inactive slot.
 *
 *   1. Pre-flight: the slot looks import-shaped and its manifest verifies.
 *   2. Smoke probes against staging MOTIS. A failure ends here, unchanged.
 *   3. Activation and rollback as {@link promoteTwoSlot} describes.
 */
export const run: StageFn = async (ctx) => {
  const startedAt = ctx.now();
  const start = Date.now();
  const stagingDir = ctx.motisStagingDataDir;

  try {
    if (!isImportShaped(stagingDir)) {
      // No staging data to promote (no import ran). This is the normal path
      // for tests and dev runs that skipped the motis-import stage. Surface as
      // skipped rather than failing the pipeline.
      return {
        stage: "promote",
        status: "skipped",
        startedAt,
        finishedAt: ctx.now(),
        durationMs: Date.now() - start,
        message: `staging dir ${stagingDir} is missing or empty; nothing to promote`,
      } satisfies StageResult;
    }

    const manifest = await verifyCandidateManifestAsync(stagingDir, ctx.abortSignal);
    assertCandidateEpochIsNew(ctx, manifest.epoch);
    const sourceManifest = readTransitSourceManifest(
      join(stagingDir, TRANSIT_SOURCE_MANIFEST_FILENAME),
    );
    verifyCapabilitySnapshot(stagingDir, manifest);
    const smokeStart = Date.now();
    const smokeReport = await runFunctionalProbes(
      STAGING_URL,
      manifest,
      smokeStart + SMOKE_BUDGET_MS,
    );
    const smokeTestDurationMs = Date.now() - smokeStart;
    if (!smokeReport.ok) {
      return {
        stage: "promote",
        status: "failed",
        startedAt,
        finishedAt: ctx.now(),
        durationMs: Date.now() - start,
        message: `aborting promote: staging probe "${smokeReport.failure?.name}" failed: ${smokeReport.failure?.evidence}`,
        artifacts: { smokeTestDurationMs, rollback: false, probes: smokeReport.outcomes },
      } satisfies StageResult;
    }

    const result = await promoteTwoSlot(ctx, manifest, startedAt, start, smokeTestDurationMs);
    if (result.status === "succeeded") {
      // Freshness records are not published data: a failed write leaves the
      // promotion as it is instead of making its outcome unknown.
      if (sourceManifest.sources.length > 0) {
        try {
          await recordPromotedSources(sourceManifest.sources);
        } catch (error) {
          ctx.logger.warn(
            `transitous-promote: feed_state import timestamp failed for ${sourceManifest.sources.length} source(s): ${(error as Error).message}`,
          );
        }
      }
      try {
        await removeUnpromotedFeeds(sourceManifest.sources);
      } catch (error) {
        ctx.logger.warn(
          `transitous-promote: removing feed_state rows outside the dataset failed: ${(error as Error).message}`,
        );
      }
    }
    return result;
  } catch (error) {
    preserveTransitPending(ctx, error);
    const err = error as Error;
    return {
      stage: "promote",
      status: "failed",
      startedAt,
      finishedAt: ctx.now(),
      durationMs: Date.now() - start,
      message: err.message,
      error: { message: err.message, stack: err.stack },
    } satisfies StageResult;
  }
};
