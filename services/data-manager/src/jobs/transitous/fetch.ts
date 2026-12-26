import { statSync } from "node:fs";
import { feedKeyForSource, recordFetchOutcomes } from "./feed-state-writer.js";
import { runFetchPipeline, scanGtfsArchives } from "./internal.js";
import { finalizeTransitSourceManifest } from "./source-manifest.js";
import type {
  FeedDownloadFailure,
  FeedFileEntry,
  JobContext,
  StageFn,
  StageResult,
  StageStatus,
} from "./types.js";

/**
 * Run Transitous's `src/fetch.py` for every selected feed file. Captures
 * per-feed failures and snapshots pre-fetch mtimes so failure
 * bookkeeping can identify which archives were freshly written. The status
 * is `"succeeded"` only if every desired source succeeded. Any missing desired
 * source makes the candidate incomplete and therefore returns `"failed"`.
 */
export const run: StageFn = async (ctx) => {
  const startedAt = ctx.now();
  const start = Date.now();
  try {
    const gtfsDir = ctx.state.gtfsDir ?? ctx.outDir;
    const selectedFeedFiles = ctx.state.selectedFeedFiles ?? [];

    // Snapshot the mtime of every existing archive so that, on a partial
    // failure, we can tell which entries fetch.py actually rewrote during
    // this run versus archives left over from a previous run.
    const preFetchMtimes = new Map<string, number>();
    for (const archive of scanGtfsArchives(gtfsDir)) {
      try {
        preFetchMtimes.set(archive.path, statSync(archive.path).mtimeMs);
      } catch {
        // Best effort.
      }
    }
    ctx.state.preFetchMtimes = preFetchMtimes;

    const parseFailures: FeedDownloadFailure[] = selectedFeedFiles.flatMap((feed) =>
      feed.parseFailure ? [feed.parseFailure] : [],
    );
    const runnableFeedFiles = selectedFeedFiles.filter((feed) => !feed.parseFailure);

    const fetchFailures = await runFetchPipeline(runnableFeedFiles, ctx.runScript, ctx.logger);
    const failures: FeedDownloadFailure[] = [...parseFailures, ...fetchFailures];
    ctx.state.fetchFailures = failures;

    // Persist per-feed fetch outcomes so the staleness-alert cron (G2) sees
    // which feeds successfully refreshed and which failed. Best-effort: a DB
    // outage here is logged at warn level and otherwise non-fatal.
    await persistFetchOutcomes(selectedFeedFiles, failures, ctx);

    if (failures.length === 0) await finalizeTransitSourceManifest(ctx);

    // A feed file with N active schedule sources may surface 1..N failures
    // attributable to specific sources. We treat the stage as fully failed
    // when every selected source failed, partial when only some did.
    const selectedCount = ctx.state.selectedCount ?? 0;
    const fetchedCount = Math.max(0, selectedCount - failures.length);
    const status: StageStatus = failures.length > 0 ? "failed" : "succeeded";

    const finishedAt = ctx.now();
    return {
      stage: "fetch",
      status,
      startedAt,
      finishedAt,
      durationMs: Date.now() - start,
      message:
        failures.length === 0
          ? `Fetched ${selectedCount} feed source(s)`
          : `Fetched ${fetchedCount}/${selectedCount} feed source(s); ${failures.length} failure(s)`,
      artifacts: {
        fetched: fetchedCount,
        failed: failures,
      },
    } satisfies StageResult;
  } catch (error) {
    const err = error as Error;
    return {
      stage: "fetch",
      status: "failed",
      startedAt,
      finishedAt: ctx.now(),
      durationMs: Date.now() - start,
      message: err.message,
      error: { message: err.message, stack: err.stack },
    };
  }
};

export type { JobContext };

/**
 * Push per-feed fetch outcomes into `data_manager.feed_state`. Each selected
 * source generates one row; if a `FeedDownloadFailure` referenced the source
 * the outcome is `ok: false`, otherwise `ok: true`. DB errors are logged but
 * do not propagate (they would otherwise mask the genuine fetch result).
 */
async function persistFetchOutcomes(
  selectedFeedFiles: FeedFileEntry[],
  failures: FeedDownloadFailure[],
  ctx: JobContext,
): Promise<void> {
  // Match failures on (region, synthesized source id) so feeds with the same id
  // in two subdivisions (e.g. us-ca and us-ny) stay distinct.
  const failed = new Set(
    failures.map((failure) => `${failure.region}\u0000${failure.id.toLowerCase()}`),
  );
  const outcomes = selectedFeedFiles.flatMap((feed) =>
    feed.activeScheduleSources.map((source) => {
      const key = feedKeyForSource(feed, source.name, source.region);
      return {
        region: key.region,
        name: key.name,
        ok: !failed.has(`${source.region}\u0000${source.id.toLowerCase()}`),
      };
    }),
  );
  if (outcomes.length === 0) return;
  try {
    await recordFetchOutcomes(outcomes);
  } catch (err) {
    ctx.logger.warn(
      `transitous-fetch: feed_state write failed for ${outcomes.length} source(s): ${(err as Error).message}`,
    );
  }
}
