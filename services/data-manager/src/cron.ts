import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as durableDelay } from "node:timers/promises";
import { manageWorld, worldHealth } from "@openmapx/cli/openfreemap";
import {
  type DataExecutionInput,
  type DataExecutionStatus,
  DEFAULT_CATALOG_BRANCH,
  isDataExecutionTerminal,
} from "@openmapx/core/data-manager-contracts";

import { OVERTURE_PLACES_SCHEMA_VERSION } from "@openmapx/core/published-data";
import { envString } from "@openmapx/core/server-env";
import {
  FEED_PROXY_CONFIG_FILENAME,
  FEED_PROXY_CONFIG_SUBDIR,
} from "@openmapx/motis-feed-proxy-config";
import { Cron } from "croner";
import type { FastifyBaseLogger } from "fastify";
import { z } from "zod/v4";
import { consumedEndpoint } from "./capability-endpoints.js";
import { appliedRegion, readUpdateFacts } from "./data-operations.js";
import { db, sql } from "./db/index.js";
import {
  assertDataMutationAdmission,
  isDataAdmissionBusy,
  ScheduledJobDeferred,
} from "./jobs/execution/admission.js";
import type { DataExecutionReceiver } from "./jobs/execution/api.js";
import { startLocalDataExecution } from "./jobs/execution/local.js";
import { createGithubIssueSink, type GithubIssueSink } from "./jobs/github-issue-sink.js";
import { discoverLatestOvertureRelease } from "./jobs/overture/pull.js";
import { overtureLinksOutstanding } from "./jobs/overture/rebuild-links.js";
import { compareOvertureReleases } from "./jobs/overture/retention.js";
import { createSearchIndexRuntimeState, getSearchIndexStatus } from "./jobs/search-index/state.js";
import {
  type BakePredictedDeps,
  type BakePredictedResult,
  bakePredicted as bakePredictedDefault,
} from "./jobs/traffic/bake-predicted.js";
import { ensureTrafficExtract, isTrafficExtractStale } from "./jobs/traffic/ensure-extract.js";
import {
  filterWaysToEdges,
  loadWaysToEdges,
  type RefreshWaysToEdgesResult,
  refreshWaysToEdges as refreshWaysToEdgesDefault,
} from "./jobs/traffic/ways-to-edges.js";
import type { MotisOperationsPolicy } from "./jobs/transitous/operations-profile.js";
import type { SingleFlightController } from "./jobs/transitous/single-flight.js";
import {
  detectStaleFeeds,
  emitFeedAlerts,
  emitPipelineFailureAlert,
} from "./jobs/transitous/staleness-alerts.js";
import type { StateStore } from "./state.js";
import {
  createTrafficLiveService,
  type TrafficLiveOptions,
  type TrafficLiveService,
} from "./traffic-live-service.js";
import { pickCronExpression, pickOptInCronExpression } from "./utils/cron-expression.js";

/**
 * Default cron expressions. The sync runs once daily at 03:00 UTC: late
 * enough that European feed publishers have rolled their nightly bundles,
 * early enough that operators see the result before their morning. The
 * feed-proxy reload heartbeat fires every 15 minutes so a freshly-written
 * `conf/default.conf` from a previous sync stage is picked up within a quarter
 * hour even if the sync's own `nginx -s reload` failed (network glitch,
 * container restart, etc.).
 */
const TRANSITOUS_SYNC_CRON_DEFAULT = "0 3 * * *";
const TRANSITOUS_FEED_PROXY_RELOAD_CRON_DEFAULT = "*/15 * * * *";
/**
 * Per-feed staleness alert cron. Runs daily at 04:00 UTC so it
 * fires once the 03:00 sync above has finished writing `last_fetched_at` +
 * `consecutive_failures`. Same disable sentinels apply.
 */
const TRANSITOUS_STALENESS_CHECK_CRON_DEFAULT = "0 4 * * *";
/**
 * Slow guard cron for the Valhalla traffic.tar extract. Daily at 05:00 UTC:
 * well past the 03:00 Transitous sync and any operator-triggered Overture/OSM
 * tile rebuild, so a same-day graph rebuild is caught before the next
 * request could hit a stale, edge-count-mismatched extract (see
 * `ensureTrafficExtract`'s ordering-constraint doc comment).
 */
const TRAFFIC_EXTRACT_CRON_DEFAULT = "0 5 * * *";
/**
 * Live-speed writer cron: fetches the OpenConditions speed feed and pokes
 * the current values straight into `traffic.tar`'s mmapped records. Every 2
 * minutes: frequent enough that live speeds feel current. A tick that finds
 * the previous cycle still running is skipped.
 */
const TRAFFIC_LIVE_CRON_DEFAULT = "*/2 * * * *";
/**
 * Predicted-traffic bake cron: fetches OpenConditions' historical speed
 * profiles and bakes them into Valhalla's loose graph tiles, then rebuilds
 * the traffic.tar extract + way-to-edge map and restarts Valhalla. Weekly,
 * Monday 06:00 UTC, after the OpenConditions profile-derive job (Monday
 * 03:30) has had time to publish a fresh `segments/profiles.json`, and well
 * past the 05:00 daily extract-guard cron so the two rebuild chains don't
 * race the same `traffic.tar`/way-to-edge map. Unlike the every-2-minute live
 * writer, this bake shells out to a slow tile-rewriting tool and restarts
 * Valhalla, so it runs far less often.
 */
const TRAFFIC_PREDICTED_CRON_DEFAULT = "0 6 * * 1";
/** Overture release check: weekly, Tuesday 06:00 UTC, after the daily extract guard. */
const OVERTURE_SYNC_CRON_DEFAULT = "0 6 * * 2";
/** How long a scheduled run waits for another data job before it is given up. */
const SCHEDULED_RUN_MAX_WAIT_MINUTES = 60;
const SCHEDULED_RUN_RETRY_MS = 15_000;

export interface CronLogger {
  info: (msg: string, extra?: Record<string, unknown>) => void;
  warn: (msg: string, extra?: Record<string, unknown>) => void;
  error: (msg: string, extra?: Record<string, unknown>) => void;
}

export interface CronSetupOptions extends TrafficLiveOptions {
  catalogReview?: Pick<
    ReturnType<typeof import("./jobs/transitous/catalog-review.js").createCatalogReviewService>,
    "resolveCatalogProposal"
  >;
  executionReceiver?: DataExecutionReceiver;
  dataDir: string;
  countries: string[];
  operationsPolicy?: MotisOperationsPolicy;
  store: StateStore;
  singleFlight: SingleFlightController;
  logger: FastifyBaseLogger | CronLogger;
  /** Override default schedule strings (e.g. for tests). */
  syncCronExpression?: string;
  feedProxyReloadCronExpression?: string;
  /** Override the staleness-alert schedule (e.g. for tests). */
  stalenessCheckCronExpression?: string;
  /**
   * Test seam: invoked instead of querying Postgres + (optionally) GitHub
   * from `runStalenessCheckNow`. Production callers omit this and get the
   * real `detectStaleFeeds` + GitHub sink wiring.
   */
  runStalenessCheck?: () => Promise<void>;
  /** Test seam: pre-built GitHub sink. Overrides env-var lookup. */
  githubIssueSink?: GithubIssueSink | null;
  /** Region the Overture jobs refresh. A Geofabrik path; defaults to OPENMAPX_REGION. Without one they do not run. */
  overtureRegion?: string;
  /** Override where the host publishes the applied configuration (e.g. for tests). */
  configurationInfraDir?: string;
  /** Override the Overture release-check schedule (e.g. for tests). */
  overtureCronExpression?: string;
  /** Retry schedule for the independently durable OSM↔Overture link rebuild. */
  overtureConflationRetryCronExpression?: string;
  /**
   * Test seam: directly enable/disable the Overture cron without touching
   * OVERTURE_ENABLED. When omitted, the env var governs.
   */
  overtureEnabled?: boolean;
  /** Test seam: resolve the latest published Overture release. */
  discoverOvertureRelease?: () => Promise<string>;
  /** Test seam: read the release installed in Postgres for a region. */
  getInstalledOvertureRelease?: (region: string) => Promise<string | null>;
  /** Test seam: whether a rebuild of the Overture links would do anything. */
  overtureLinksOutstanding?: (region: string) => Promise<boolean>;
  /** Test seam: whether another builder version wrote the installed places. */
  hasOutdatedOverturePlaces?: () => Promise<boolean>;
  /** Override the traffic-extract guard cron schedule (e.g. for tests). */
  trafficExtractCronExpression?: string;
  ensureTrafficExtract?: typeof ensureTrafficExtract;
  isTrafficExtractStale?: typeof isTrafficExtractStale;
  /**
   * Resolves the set of OSM way ids the live-speed writer currently covers.
   * The entrypoint wires this to `fetchCoveredWayIds` (the same road-conditions
   * speed feed the writer consumes) when a road-conditions feed is installed; when
   * absent, the startup/guard way-to-edge refresh logs and skips rather than
   * writing a map filtered down to nothing: the whole live-traffic chain then
   * stays disabled.
   */
  getCoveredWayIds?: () => Promise<Set<number>>;
  refreshWaysToEdges?: (
    coveredWayIds: Set<number>,
    deps?: { logger?: { info: (msg: string, extra?: Record<string, unknown>) => void } },
  ) => Promise<RefreshWaysToEdgesResult>;
  /** Override the live-traffic writer cron schedule (e.g. for tests). */
  trafficLiveCronExpression?: string;
  /**
   * Base URL of the road-conditions feed (`GET {url}/segments/speed.csv`).
   * Defaults to the endpoint of the installed service that provides
   * `road-conditions-feed`; without one the live-traffic cron isn't scheduled
   * at all, such a service is an optional community extension.
   */
  roadConditionsFeedUrl?: string;
  /**
   * Token sent as `Authorization: Bearer` with every feed read, so restricted
   * sources reach the traffic graph too. Defaults to the token the provider's
   * extension gave data-manager; without one, reads are in public scope.
   */
  roadConditionsFeedToken?: string;
  /** Override the predicted-traffic bake cron schedule (e.g. for tests). */
  trafficPredictedCronExpression?: string;
  /**
   * The bake prepares CSVs and asks the operations agent to apply them. Gated on
   * `roadConditionsFeedUrl` exactly like the live-traffic writer above.
   */
  bakePredicted?: (deps: BakePredictedDeps) => Promise<BakePredictedResult>;
  /**
   * Override the auto-bump schedule. Auto-bump is OPT-IN: unlike the daily
   * sync, an unset/empty value leaves it disabled: operators enable it
   * explicitly with `TRANSITOUS_AUTO_BUMP_CRON`.
   */
  autoBumpCronExpression?: string;
}

/** The scheduled jobs, each `null` when its schedule is disabled. */
interface CronJobs {
  syncCron: Cron | null;
  feedProxyReloadCron: Cron | null;
  stalenessCheckCron: Cron | null;
  overtureCron: Cron | null;
  overtureConflationRetryCron: Cron | null;
  /** Street extract refresh; null unless `OSM_REFRESH_CRON` is set (opt-in). */
  osmRefreshCron: Cron | null;
  /** Slow guard cron that rebuilds the Valhalla traffic.tar when it's stale. */
  trafficExtractCron: Cron | null;
  /** Live-traffic writer cron; null when no road-conditions feed is installed. */
  trafficLiveCron: Cron | null;
  /** Predicted-traffic bake cron; null when no road-conditions feed is installed. */
  trafficPredictedCron: Cron | null;
  /** Weekly auto-bump cron; null unless `TRANSITOUS_AUTO_BUMP_CRON` is set (opt-in). */
  autoBumpCron: Cron | null;
}

export interface CronHandles extends CronJobs {
  /** Stop all cron jobs; awaitable shutdown lives on the caller. */
  stop: () => void;
  /** The live-speed writer: run a cycle, read what it applied, close its writer. */
  trafficLive: TrafficLiveService;
  /**
   * Admits a data job that nobody is waiting for. Data Manager runs one data
   * job at a time, so a run that meets another job retries its admission until
   * that job has finished. Until it is admitted, later runs of the same job are
   * skipped. The two-minute live-traffic cycle runs beside other jobs and does
   * not come through here.
   */
  admitInTurn: <T>(job: string, admit: () => Promise<T>) => Promise<T>;
  /** Test seam: directly invoke the sync handler as if the cron fired. */
  runSyncNow: () => Promise<void>;
  /** Test seam: directly invoke the heartbeat as if the cron fired. */
  runFeedProxyReloadNow: () => Promise<void>;
  /** Test seam: directly invoke the staleness-alert handler. */
  runStalenessCheckNow: () => Promise<void>;
  /** Test seam: directly invoke the Overture release sync handler. */
  runOvertureNow: () => Promise<void>;
  /** Test seam: retry link rebuilding without release discovery or Places ingest. */
  runOvertureConflationRetryNow: () => Promise<void>;
  /**
   * Run once at startup: re-imports places an older builder wrote, otherwise
   * retries link rebuilding.
   */
  runOvertureStartupNow: () => Promise<void>;
  /** Test seam: directly invoke the street extract refresh as if the cron fired. */
  runOsmRefreshNow: () => Promise<void>;
  /**
   * Run once at data-manager startup (before any job that depends on
   * traffic.tar existing, e.g. the live-speed writer cron below). Callers
   * invoke this explicitly right after `setupCron` returns. It is not fired
   * by `setupCron` itself so construction stays side-effect-free for tests.
   */
  runTrafficExtractStartupNow: () => Promise<void>;
  /** Test seam: directly invoke the traffic-extract guard as if the cron fired. */
  runTrafficExtractGuardNow: () => Promise<void>;
  /** Test seam: directly invoke the way_id-to-GraphId map refresh. */
  runWaysToEdgesRefreshNow: () => Promise<void>;
  /** Test seam: directly invoke the predicted-traffic bake as if the cron fired. */
  runTrafficPredictedNow: () => Promise<void>;
  /** Test seam: directly invoke the auto-bump handler as if the cron fired. */
  runAutoBumpNow: () => Promise<void>;
}

/** One row of the schedule table. */
interface ScheduledJob {
  /** Croner job name. */
  name: string;
  /** The resolved schedule; null leaves the job unscheduled. */
  expression: string | null;
  run: () => Promise<void>;
  /** Logged when a run rejects. Runs log their own failures; this is the last resort. */
  onReject: { level: "error" | "warn"; message: string };
  /** Logged once when the job is scheduled, with its expression. */
  scheduled: string;
  scheduledDetails?: Record<string, unknown>;
  /** Logged once when the job is not scheduled. */
  disabled: string;
}

function asCronLogger(logger: FastifyBaseLogger | CronLogger): CronLogger {
  // FastifyBaseLogger expects `(obj, msg)` ordering; CronLogger uses `(msg, obj)`.
  // Both shapes are common so we normalise to a single call site here.
  if ("info" in logger && typeof (logger as CronLogger).info === "function") {
    // Detect FastifyBaseLogger by the presence of `.child`: Pino-style.
    const maybePino = logger as FastifyBaseLogger;
    if (typeof maybePino.child === "function") {
      return {
        info: (msg, extra) => (extra ? maybePino.info(extra, msg) : maybePino.info(msg)),
        warn: (msg, extra) => (extra ? maybePino.warn(extra, msg) : maybePino.warn(msg)),
        error: (msg, extra) => (extra ? maybePino.error(extra, msg) : maybePino.error(msg)),
      };
    }
  }
  return logger as CronLogger;
}

/** Schedule one table row and log whether it runs. */
function startJob(job: ScheduledJob, log: CronLogger): Cron | null {
  if (!job.expression) {
    log.info(job.disabled);
    return null;
  }
  const cron = new Cron(job.expression, { name: job.name, protect: true }, () =>
    // Return the full job lifetime so Croner keeps overlap protection.
    job.run().catch((err) => {
      if (err instanceof ScheduledJobDeferred) return log.info(err.message);
      log[job.onReject.level](job.onReject.message, { err: (err as Error).message });
    }),
  );
  log.info(job.scheduled, { expression: job.expression, ...job.scheduledDetails });
  return cron;
}

/**
 * The Overture release installed for `region`; none when the places are those
 * of another region or an older builder wrote them.
 */
export async function getInstalledOvertureRelease(region: string): Promise<string | null> {
  try {
    const rows = await sql<{ release: string }[]>`
      SELECT release FROM overture_places.conflation_state
       WHERE singleton = 1 AND region = ${region}
         AND schema_version = ${OVERTURE_PLACES_SCHEMA_VERSION}`;
    return rows[0]?.release ?? null;
  } catch {
    return null;
  }
}

/** Whether published Overture places were written by another builder version. */
export async function hasOutdatedOverturePlaces(): Promise<boolean> {
  try {
    const rows = await db.execute<{ outdated: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM overture_places.conflation_state
          WHERE singleton = 1 AND schema_version <> ${OVERTURE_PLACES_SCHEMA_VERSION}
       ) AS outdated`,
    );
    return rows[0]?.outdated === true;
  } catch {
    return false;
  }
}

const transitFailureSchema = z.object({
  results: z.array(
    z.object({
      stage: z.string(),
      status: z.string(),
      error: z.object({ message: z.string() }).optional(),
    }),
  ),
});

/**
 * Wire up the data-manager's scheduled jobs: the Transitous sync, feed-proxy
 * heartbeat, staleness alerts and auto-bump, the Overture sync and link retry,
 * the street extract refresh, and the traffic extract guard, live writer and
 * predicted bake. They are owned by the data-manager process so that they share
 * its inflight lock (one sync at a time, no matter the trigger).
 */
export function setupCron(options: CronSetupOptions): CronHandles {
  const log = asCronLogger(options.logger);

  // Resolve the GitHub issue sink once. The env-var path is opt-in: without
  // both `TRANSITOUS_ALERT_GH_TOKEN` and `TRANSITOUS_ALERT_GH_REPO` the
  // staleness check only emits log lines.
  const githubIssue: GithubIssueSink | null =
    options.githubIssueSink !== undefined
      ? options.githubIssueSink
      : createGithubIssueSink({
          token: process.env.TRANSITOUS_ALERT_GH_TOKEN,
          repository: process.env.TRANSITOUS_ALERT_GH_REPO,
        });

  let lastFeedProxyReloadAt: number | null = null;
  const feedProxyConfPath = join(
    options.dataDir,
    "motis-feed-proxy",
    FEED_PROXY_CONFIG_SUBDIR,
    FEED_PROXY_CONFIG_FILENAME,
  );

  const shutdown = new AbortController();
  const assertNotStopping = (job: string): void => {
    if (shutdown.signal.aborted) throw new ScheduledJobDeferred(job, "Data Manager is stopping");
  };
  const pendingJobs = new Set<string>();
  const admitInTurn: CronHandles["admitInTurn"] = async (job, admit) => {
    // Taken before the first attempt: while a run waits for its next one, a later
    // run could otherwise get in between and do the same work.
    if (pendingJobs.has(job)) throw new ScheduledJobDeferred(job, "an earlier run is pending");
    pendingJobs.add(job);
    const giveUpAt = Date.now() + SCHEDULED_RUN_MAX_WAIT_MINUTES * 60_000;
    let waiting = false;
    try {
      for (;;) {
        // Also before the first attempt: a run of several jobs can reach its next one here.
        assertNotStopping(job);
        try {
          return await admit();
        } catch (err) {
          if (!isDataAdmissionBusy(err)) throw err;
        }
        if (!waiting) {
          waiting = true;
          log.info(`${job}: waiting for another data job to finish`);
        }
        if (Date.now() >= giveUpAt)
          throw Error(
            `Another data job or host update was still running after ${SCHEDULED_RUN_MAX_WAIT_MINUTES} minutes`,
          );
        await durableDelay(SCHEDULED_RUN_RETRY_MS, undefined, { signal: shutdown.signal }).catch(
          () => {},
        );
      }
    } finally {
      pendingJobs.delete(job);
    }
  };

  const receiver = () => {
    if (!options.executionReceiver) throw Error("Durable data execution receiver is unavailable");
    return options.executionReceiver;
  };
  /** Checks for a stop itself, because a job can read a database or a network source first. */
  const admitJob = async (input: DataExecutionInput): Promise<DataExecutionStatus> => {
    assertNotStopping(input.kind);
    return receiver().admitLocal(input, { trigger: "cron" });
  };
  const observeOwned = async (status: DataExecutionStatus) => {
    let current = status;
    while (!isDataExecutionTerminal(current) || current.publication === "unknown") {
      const remaining = status.deadlineAt - Date.now();
      if (remaining <= 0)
        throw Error(`Data execution ${status.id} observation pending at its original deadline`);
      await durableDelay(Math.min(250, remaining));
      const found = await receiver().inspect(status.id);
      if (
        !found ||
        found.operationKey !== status.operationKey ||
        found.fingerprint !== status.fingerprint ||
        found.admittedAt !== status.admittedAt ||
        found.deadlineAt !== status.deadlineAt
      )
        throw Error(`Data execution ${status.id} requires retained reconciliation`);
      current = found;
    }
    return current;
  };
  const requireSuccessful = async (status: DataExecutionStatus) => {
    const result = await observeOwned(status);
    if (result.status !== "succeeded" && result.status !== "partially_succeeded")
      throw Error(`Data execution ${result.id} ${result.status}`);
    return result;
  };
  const runSync = async (): Promise<void> => {
    try {
      const admitted = await admitInTurn("transit-sync", () =>
        admitJob({ kind: "transit-sync", countries: options.countries }),
      );
      log.info("transitous-cron: queued durable sync", { jobId: admitted.id });
      const result = await observeOwned(admitted);
      log.info("transitous-cron: sync settled", { jobId: result.id, status: result.status });
      if (result.status !== "succeeded") {
        const trusted = receiver().legacyResult(result.id),
          failure = transitFailureSchema.safeParse(trusted),
          failed = failure.success
            ? failure.data.results.find((stage) => stage.status === "failed")
            : undefined;
        await emitPipelineFailureAlert({
          alert: {
            trigger: "cron",
            jobId: result.id,
            failedStage: failed?.stage,
            reason:
              failed?.error?.message ??
              result.diagnostics.tail.at(-1)?.message ??
              `Transit execution ${result.status}`,
          },
          log,
          githubIssue: githubIssue ?? undefined,
        });
      }
    } catch (err) {
      if (err instanceof ScheduledJobDeferred) log.info(err.message);
      else
        log.error("transitous-cron: sync remains failed or pending", {
          err: (err as Error).message,
        });
    }
    await runStalenessCheck();
  };

  const defaultStalenessCheck = async (): Promise<void> => {
    const alerts = await detectStaleFeeds();
    if (alerts.length === 0) {
      log.info("transitous-cron: staleness check found no alerts");
      return;
    }
    await emitFeedAlerts({
      alerts,
      log,
      githubIssue: githubIssue ?? undefined,
    });
  };

  const runStalenessCheck = options.runStalenessCheck ?? defaultStalenessCheck;

  /** Scheduled checks create paired proposals only. Activation always requires review. */
  const runAutoBump = async (): Promise<void> => {
    const { catalogReview } = options;
    if (!catalogReview) throw Error("Installed paired catalog resolver is unavailable");
    const proposal = await admitInTurn("transit-proposal", () =>
      catalogReview.resolveCatalogProposal({
        branch: envString("TRANSITOUS_AUTO_BUMP_BRANCH", DEFAULT_CATALOG_BRANCH),
        actor: { trigger: "cron" },
      }),
    );
    log.info("transitous-auto-bump: paired proposal retained for administrator review", {
      proposalId: proposal.proposalId,
    });
  };

  const runFeedProxyReload = async (): Promise<void> => {
    if (!existsSync(feedProxyConfPath)) {
      // Feed-proxy isn't deployed yet (fresh stack). Nothing to do.
      return;
    }
    let mtimeMs: number;
    try {
      mtimeMs = statSync(feedProxyConfPath).mtimeMs;
    } catch (err) {
      log.warn(`transitous-cron: ${FEED_PROXY_CONFIG_FILENAME} stat failed`, {
        err: (err as Error).message,
      });
      return;
    }
    if (lastFeedProxyReloadAt !== null && mtimeMs <= lastFeedProxyReloadAt) {
      // No change since last reload: heartbeat is a no-op.
      return;
    }
    try {
      await requireSuccessful(
        await admitInTurn("reload-feed-proxy", () =>
          receiver().admitMaintenance("reload-feed-proxy", { trigger: "cron" }),
        ),
      );
      lastFeedProxyReloadAt = mtimeMs;
      log.info("transitous-cron: feed-proxy reloaded", { mtimeMs });
    } catch (err) {
      if (err instanceof ScheduledJobDeferred) return log.info(err.message);
      log.warn("transitous-cron: feed-proxy reload failed", {
        err: (err as Error).message,
      });
    }
  };

  const overtureEnabled =
    options.overtureEnabled ?? (process.env.OVERTURE_ENABLED || "").trim().toLowerCase() === "true";

  // Compose passes an unset region as an empty string.
  const configuredRegion = envString("OPENMAPX_REGION", "").trim();
  /**
   * Data Manager keeps its region until it is recreated. Until then, a job for it
   * would replace the places of the new region, or add an extract beside its own.
   */
  const assertRegionApplied = (job: string, region: string): void => {
    const applied = appliedRegion(options.configurationInfraDir);
    if (applied !== undefined && applied !== region)
      throw new ScheduledJobDeferred(
        job,
        "the region has changed. Run openmapx system converge to start Data Manager with it",
      );
  };

  const overtureRegion = options.overtureRegion ?? configuredRegion;
  const installedOvertureRelease =
    options.getInstalledOvertureRelease ?? getInstalledOvertureRelease;

  const linksOutstanding =
    options.overtureLinksOutstanding ??
    ((region: string) => overtureLinksOutstanding({ sql, region, dataDir: options.dataDir }));

  const runOvertureConflationRetry = async (): Promise<void> => {
    if (!overtureRegion) return;
    try {
      const admitted = await admitInTurn("overture-conflate", async () => {
        if (!(await installedOvertureRelease(overtureRegion))) return null;
        if (!(await linksOutstanding(overtureRegion))) return null;
        return admitJob({ kind: "overture-conflate", region: overtureRegion });
      });
      if (admitted) await requireSuccessful(admitted);
    } catch (err) {
      if (err instanceof ScheduledJobDeferred) return log.info(err.message);
      log.error("overture-conflation: durable retry failed or remains pending", {
        err: (err as Error).message,
      });
    }
  };

  const runOvertureSync = async (): Promise<void> => {
    if (!overtureRegion) return;
    try {
      const latest = await (options.discoverOvertureRelease ?? discoverLatestOvertureRelease)();
      const admitted = await admitInTurn("overture-sync", async () => {
        const installed = await installedOvertureRelease(overtureRegion);
        // Read after everything this run waited for, which leaves time to change it.
        assertRegionApplied("overture-sync", overtureRegion);
        if (installed && compareOvertureReleases(latest, installed) <= 0) return null;
        return admitJob({ kind: "overture-sync", region: overtureRegion });
      });
      if (!admitted) {
        await runOvertureConflationRetry();
        return;
      }
      const result = await requireSuccessful(admitted);
      if (result.status === "partially_succeeded")
        log.warn("overture-cron: Places imported; link rebuild remains incomplete", {
          jobId: result.id,
          diagnostics: result.diagnostics,
        });
      await runStalenessCheck();
    } catch (err) {
      if (err instanceof ScheduledJobDeferred) return log.info(err.message);
      log.error("overture-cron: durable sync failed or remains pending", {
        err: (err as Error).message,
      });
    }
  };

  const runOvertureStartup = async (): Promise<void> => {
    if (!overtureRegion) return;
    if (await (options.hasOutdatedOverturePlaces ?? hasOutdatedOverturePlaces)()) {
      log.info("overture: installed places use an outdated layout; re-importing");
      await runOvertureSync();
      return;
    }
    await runOvertureConflationRetry();
  };

  const runOsmRefresh = async (): Promise<void> => {
    const { result } = await requireSuccessful(
      await admitInTurn("download-osm", async () => {
        assertRegionApplied("download-osm", configuredRegion);
        return admitJob({ kind: "download-osm", region: configuredRegion });
      }),
    );
    const osm = result?.kind === "download-osm" ? result.sourceIdentity : undefined;
    // Before the index build, which can outlast the time the short link job
    // waits. An unchanged extract is linked too, in case an earlier run could not.
    try {
      const linking = await admitInTurn("link-current", async () => {
        const applied = readUpdateFacts(options.configurationInfraDir);
        if (!applied?.facts.streetConsumer || applied.facts.region !== configuredRegion)
          return null;
        return admitJob({
          kind: "link-current",
          revisionId: applied.revisionId,
          sources: ["osm"],
          expectedSources: { osm },
        });
      });
      if (linking) await requireSuccessful(linking);
    } catch (err) {
      // The index is built from the download itself, so it does not need the links.
      if (err instanceof ScheduledJobDeferred) log.info(err.message);
      else log.error("osm-refresh: linking the extract failed", { err: (err as Error).message });
    }
    const indexing = await admitInTurn("search-index-build", async () => {
      const index = await getSearchIndexStatus({
        dataDir: options.dataDir,
        store: options.store,
        sql,
        runtimeState: createSearchIndexRuntimeState(),
      });
      if (!index?.stale || index.region !== configuredRegion) return null;
      assertRegionApplied("search-index-build", configuredRegion);
      return admitJob({ kind: "search-index-build", region: configuredRegion });
    });
    if (indexing) await requireSuccessful(indexing);
  };

  const roadConditionsFeed =
    options.roadConditionsFeedUrl === undefined
      ? consumedEndpoint("road-conditions-feed", { warn: (message) => log.warn(message) })
      : null;
  const roadConditionsFeedUrl = options.roadConditionsFeedUrl ?? roadConditionsFeed?.url ?? "";
  const roadConditionsFeedToken =
    options.roadConditionsFeedToken ?? roadConditionsFeed?.token ?? "";

  const ensureExtract = options.ensureTrafficExtract ?? ensureTrafficExtract;
  const checkExtractStale = options.isTrafficExtractStale ?? isTrafficExtractStale;

  const refreshWaysToEdges = options.refreshWaysToEdges ?? refreshWaysToEdgesDefault;

  // The way_id → GraphId map is refreshed from the current OpenConditions key
  // set so both traffic writers see ways added since the last graph rebuild.
  // It runs inside a traffic-maintenance execution.
  const refreshWaysToEdgesMap = async (refilter = false): Promise<void> => {
    if (!options.getCoveredWayIds) {
      log.info("ways-to-edges: refresh skipped (no covered-way-id source configured)");
      return;
    }
    try {
      const coveredWayIds = await options.getCoveredWayIds();
      // Live misses need only the existing, generation-checked raw map.
      // Keep watchdog regeneration for scheduled maintenance and the bake.
      const refresh = refilter
        ? (options.refreshWaysToEdges ?? filterWaysToEdges)
        : refreshWaysToEdges;
      const result = await refresh(coveredWayIds, { logger: log });
      log.info("ways-to-edges: refresh complete", {
        wayCount: result.wayCount,
        edgeCount: result.edgeCount,
      });
    } catch (err) {
      log.error("ways-to-edges: refresh failed", { err: (err as Error).message });
      throw err;
    }
  };
  /** Runs `steps` in order as one traffic-maintenance execution. A failed step
   * does not skip the next; the execution fails if any step failed. */
  const trafficMaintenance = async (
    task: "extract-startup" | "extract-guard" | "ways-to-edges",
    ...steps: Array<() => Promise<void>>
  ): Promise<void> => {
    try {
      const { completion } = await admitInTurn(`traffic-maintenance ${task}`, () =>
        startLocalDataExecution(
          { kind: "traffic-maintenance", task },
          async () => {
            let failure: unknown;
            for (const step of steps) await step().catch((err: unknown) => (failure ??= err));
            if (failure) throw failure;
          },
          { trigger: "cron" },
        ),
      );
      await completion;
    } catch (err) {
      if (err instanceof ScheduledJobDeferred) return log.info(err.message);
      log.error(`traffic-maintenance: ${task} failed`, { err: (err as Error).message });
    }
  };

  // The extract exists for the traffic writers, which read OpenConditions.
  const trafficExtractUnused = (phase: string): boolean => {
    if (roadConditionsFeedUrl) return false;
    log.info(`traffic-extract: ${phase} skipped (no road-conditions feed service installed)`);
    return true;
  };

  const runWaysToEdgesRefresh = (refilter = false): Promise<void> =>
    trafficMaintenance("ways-to-edges", () => refreshWaysToEdgesMap(refilter));

  const runTrafficExtractStartup = async (): Promise<void> => {
    if (trafficExtractUnused("startup check")) return;
    let graphRebuilt = false;
    await trafficMaintenance(
      "extract-startup",
      async () => {
        try {
          const result = await ensureExtract({ logger: log });
          graphRebuilt = result.built;
          log.info("traffic-extract: startup check complete", { built: result.built });
        } catch (err) {
          log.error("traffic-extract: startup ensure failed", { err: (err as Error).message });
          throw err;
        }
      },
      // A watchdog rebuild can finish while Data Manager is down. Check
      // the filtered map even if this startup found a current extract.
      async () => {
        if (!options.getCoveredWayIds) return;
        if (!graphRebuilt && (await loadWaysToEdges().catch(() => null))) return;
        log.info("ways-to-edges: refreshing missing or stale map at startup");
        await refreshWaysToEdgesMap();
      },
    );
  };

  const runTrafficExtractGuard = async (): Promise<void> => {
    if (trafficExtractUnused("guard")) return;
    await trafficMaintenance(
      "extract-guard",
      async () => {
        try {
          const stale = await checkExtractStale();
          if (stale) {
            // A stale extract doesn't fail soft: Valhalla throws mid-request
            // when the traffic tile's directed_edge_count disagrees with the
            // graph tile, so rebuild eagerly rather than wait for a request to
            // surface it. `force` skips the redundant presence check: we
            // already know the file exists, just that it's outdated.
            log.info("traffic-extract: graph tiles newer than traffic.tar, rebuilding");
            const result = await ensureExtract({ logger: log, force: true });
            log.info("traffic-extract: guard rebuild complete", { built: result.built });
          } else {
            log.info("traffic-extract: guard check found no rebuild needed");
          }
        } catch (err) {
          log.error("traffic-extract: guard check failed", { err: (err as Error).message });
          throw err;
        }
      },
      // Unconditional, and a step of its own so an extract failure can't skip
      // it. The map's key set tracks the OpenConditions feed rather than the
      // graph, and the feed grows as sources are added; gating this on a
      // rebuild left it months stale while the live-speed writer silently
      // covered a shrinking share of the feed.
      refreshWaysToEdgesMap,
    );
  };

  let graphMaintenanceCheck: Promise<void> | null = null;
  const scheduleGraphMaintenanceCheck = (): void => {
    if (graphMaintenanceCheck) return;
    graphMaintenanceCheck = runTrafficExtractGuard().finally(() => {
      graphMaintenanceCheck = null;
    });
  };

  const trafficLive = createTrafficLiveService({
    options,
    dataDir: options.dataDir,
    log,
    roadConditionsFeedUrl,
    roadConditionsFeedToken,
    nextScheduledRun: () => crons.trafficLiveCron?.nextRun()?.getTime(),
    scheduleGraphMaintenanceCheck,
    refreshWaysToEdges: () => runWaysToEdgesRefresh(true),
  });

  const bake = options.bakePredicted ?? bakePredictedDefault;

  // Bakes OpenConditions' historical profiles into the loose graph tiles and
  // runs the full downstream rebuild chain (traffic.tar + way-to-edge map +
  // Valhalla restart) itself: this cron just gates on configuration and logs
  // the result, mirroring the live-traffic cron's shape.
  const runTrafficPredicted = async (): Promise<void> => {
    if (!roadConditionsFeedUrl) {
      log.info("traffic-predicted: skipped (no road-conditions feed service installed)");
      return;
    }
    try {
      const { completion } = await admitInTurn("traffic-predicted", () =>
        startLocalDataExecution(
          { kind: "traffic-predicted" },
          () => bake({ roadConditionsFeedUrl, roadConditionsFeedToken, logger: log }),
          { trigger: "cron" },
        ),
      );
      const result = await completion;
      log.info("traffic-predicted: cycle complete", { ...result });
    } catch (err) {
      if (err instanceof ScheduledJobDeferred) return log.info(err.message);
      log.error("traffic-predicted: cycle failed", { err: (err as Error).message });
    }
  };

  const overtureScheduled = overtureEnabled && overtureRegion !== "";
  const overtureExpr = overtureScheduled
    ? pickCronExpression(
        options.overtureCronExpression,
        "OVERTURE_SYNC_CRON",
        OVERTURE_SYNC_CRON_DEFAULT,
      )
    : null;
  const osmRefreshExpr = pickOptInCronExpression(undefined, "OSM_REFRESH_CRON");
  const trafficLiveExpr = pickCronExpression(
    options.trafficLiveCronExpression,
    "TRAFFIC_LIVE_CRON",
    TRAFFIC_LIVE_CRON_DEFAULT,
  );
  const trafficPredictedExpr = pickCronExpression(
    options.trafficPredictedCronExpression,
    "TRAFFIC_PREDICTED_CRON",
    TRAFFIC_PREDICTED_CRON_DEFAULT,
  );

  const world =
    process.env.TILESERVER_BASEMAP?.trim().toLowerCase() === "openfreemap"
      ? startJob(
          {
            name: "openfreemap-world",
            expression: pickCronExpression(undefined, "OPENFREEMAP_REFRESH_CRON", "0 3 1 * *"),
            run: async () => {
              log.info(
                await manageWorld(options.dataDir, "refresh", {
                  signal: shutdown.signal,
                  health: worldHealth("container"),
                  // Keep the admission lock around short filesystem commits,
                  // never around the network transfer or hashing.
                  commit: async (write) => {
                    await sql.begin(async (tx) => {
                      await assertDataMutationAdmission(tx);
                      write();
                    });
                  },
                }),
              );
            },
            onReject: { level: "error", message: "OpenFreeMap refresh failed" },
            scheduled: "OpenFreeMap automatic replacement scheduled",
            disabled: "OpenFreeMap automatic replacement disabled",
          },
          log,
        )
      : null;

  const schedule: Record<keyof CronJobs, ScheduledJob> = {
    syncCron: {
      name: "transitous-sync",
      expression: pickCronExpression(
        options.syncCronExpression,
        "TRANSITOUS_SYNC_CRON",
        TRANSITOUS_SYNC_CRON_DEFAULT,
      ),
      run: runSync,
      onReject: { level: "error", message: "transitous-cron: unexpected runSync rejection" },
      scheduled: "transitous-cron: sync scheduled",
      disabled: "transitous-cron: sync disabled by env",
    },
    feedProxyReloadCron: {
      name: "transitous-feed-proxy-reload",
      expression: pickCronExpression(
        options.feedProxyReloadCronExpression,
        "TRANSITOUS_FEED_PROXY_RELOAD_CRON",
        TRANSITOUS_FEED_PROXY_RELOAD_CRON_DEFAULT,
      ),
      run: runFeedProxyReload,
      onReject: { level: "warn", message: "transitous-cron: feed-proxy heartbeat threw" },
      scheduled: "transitous-cron: feed-proxy reload scheduled",
      disabled: "transitous-cron: feed-proxy reload disabled by env",
    },
    stalenessCheckCron: {
      name: "transitous-staleness-check",
      expression: pickCronExpression(
        options.stalenessCheckCronExpression,
        "TRANSITOUS_STALENESS_CHECK_CRON",
        TRANSITOUS_STALENESS_CHECK_CRON_DEFAULT,
      ),
      run: runStalenessCheck,
      onReject: { level: "warn", message: "transitous-cron: staleness check threw" },
      scheduled: "transitous-cron: staleness check scheduled",
      scheduledDetails: { githubIssueSink: githubIssue !== null },
      disabled: "transitous-cron: staleness check disabled by env",
    },
    autoBumpCron: {
      name: "transitous-auto-bump",
      expression: pickOptInCronExpression(
        options.autoBumpCronExpression,
        "TRANSITOUS_AUTO_BUMP_CRON",
      ),
      run: runAutoBump,
      onReject: { level: "error", message: "transitous-auto-bump: unexpected rejection" },
      scheduled: "transitous-auto-bump: scheduled",
      disabled: "transitous-auto-bump: disabled (opt-in; set TRANSITOUS_AUTO_BUMP_CRON)",
    },
    overtureCron: {
      name: "overture-release-sync",
      expression: overtureExpr,
      run: runOvertureSync,
      onReject: { level: "error", message: "overture-cron: unexpected rejection" },
      scheduled: "overture-cron: scheduled",
      disabled: !overtureEnabled
        ? "overture-cron: disabled (OVERTURE_ENABLED not set or false)"
        : !overtureRegion
          ? "overture-cron: disabled (no region; set OPENMAPX_REGION to the region to import)"
          : "overture-cron: disabled by cron expression sentinel",
    },
    overtureConflationRetryCron: {
      name: "overture-conflation-retry",
      expression: overtureScheduled
        ? pickCronExpression(
            options.overtureConflationRetryCronExpression,
            "OVERTURE_CONFLATION_RETRY_CRON",
            "*/15 * * * *",
          )
        : null,
      run: runOvertureConflationRetry,
      onReject: { level: "error", message: "overture-conflation: unexpected rejection" },
      scheduled: "overture-conflation: independent retry scheduled",
      disabled: "overture-conflation: independent retry cron disabled",
    },
    osmRefreshCron: {
      name: "osm-refresh",
      expression: configuredRegion ? osmRefreshExpr : null,
      run: runOsmRefresh,
      onReject: { level: "error", message: "osm-refresh: run failed" },
      scheduled: "osm-refresh: scheduled",
      disabled: !osmRefreshExpr
        ? "osm-refresh: disabled (opt-in; set OSM_REFRESH_CRON)"
        : "osm-refresh: disabled (no region; set OPENMAPX_REGION to the region to download)",
    },
    trafficExtractCron: {
      name: "valhalla-traffic-extract-guard",
      expression: pickCronExpression(
        options.trafficExtractCronExpression,
        "TRAFFIC_EXTRACT_CRON",
        TRAFFIC_EXTRACT_CRON_DEFAULT,
      ),
      run: runTrafficExtractGuard,
      onReject: { level: "error", message: "traffic-extract: guard cron threw" },
      scheduled: "traffic-extract: guard cron scheduled",
      disabled: "traffic-extract: guard cron disabled by env",
    },
    trafficLiveCron: {
      name: "traffic-live",
      expression: roadConditionsFeedUrl ? trafficLiveExpr : null,
      run: trafficLive.run,
      onReject: { level: "error", message: "traffic-live: cron threw" },
      scheduled: "traffic-live: scheduled",
      disabled: !trafficLiveExpr
        ? "traffic-live: disabled by env"
        : "traffic-live: disabled (no road-conditions feed service installed)",
    },
    trafficPredictedCron: {
      name: "traffic-predicted",
      expression: roadConditionsFeedUrl ? trafficPredictedExpr : null,
      run: runTrafficPredicted,
      onReject: { level: "error", message: "traffic-predicted: cron threw" },
      scheduled: "traffic-predicted: scheduled",
      disabled: !trafficPredictedExpr
        ? "traffic-predicted: disabled by env"
        : "traffic-predicted: disabled (no road-conditions feed service installed)",
    },
  };
  if (
    options.operationsPolicy?.profile !== "planet" &&
    !options.countries.length &&
    !options.operationsPolicy?.feedAllowList.length
  ) {
    for (const job of [
      schedule.syncCron,
      schedule.feedProxyReloadCron,
      schedule.stalenessCheckCron,
    ]) {
      job.expression = null;
      job.disabled = `${job.name} disabled: no transit selection`;
    }
  }

  // Started, and their schedules logged, in this order.
  const crons: CronJobs = {
    syncCron: startJob(schedule.syncCron, log),
    feedProxyReloadCron: startJob(schedule.feedProxyReloadCron, log),
    stalenessCheckCron: startJob(schedule.stalenessCheckCron, log),
    autoBumpCron: startJob(schedule.autoBumpCron, log),
    overtureCron: startJob(schedule.overtureCron, log),
    overtureConflationRetryCron: startJob(schedule.overtureConflationRetryCron, log),
    osmRefreshCron: startJob(schedule.osmRefreshCron, log),
    trafficExtractCron: startJob(schedule.trafficExtractCron, log),
    trafficLiveCron: startJob(schedule.trafficLiveCron, log),
    trafficPredictedCron: startJob(schedule.trafficPredictedCron, log),
  };

  function stop(): void {
    shutdown.abort();
    world?.stop();
    void trafficLive
      .closeWriter()
      .catch((err) => log.warn("traffic-live: writer shutdown failed", { err }));
    for (const cron of Object.values(crons)) cron?.stop();
    trafficLive.stop();
  }

  return {
    ...crons,
    stop,
    trafficLive,
    admitInTurn,
    runSyncNow: runSync,
    runFeedProxyReloadNow: runFeedProxyReload,
    runStalenessCheckNow: runStalenessCheck,
    runOvertureNow: runOvertureSync,
    runOvertureConflationRetryNow: runOvertureConflationRetry,
    runOvertureStartupNow: runOvertureStartup,
    runOsmRefreshNow: runOsmRefresh,
    runTrafficExtractStartupNow: runTrafficExtractStartup,
    runTrafficExtractGuardNow: runTrafficExtractGuard,
    runWaysToEdgesRefreshNow: runWaysToEdgesRefresh,
    runTrafficPredictedNow: runTrafficPredicted,
    runAutoBumpNow: runAutoBump,
    // `activeJobId` is exposed indirectly through singleFlight.getInflight()
    // for the shutdown helper: no need to surface it here.
  };
}

/**
 * Wait until any in-flight sync finishes, or `timeoutMs` elapses. Used during
 * graceful shutdown so SIGTERM doesn't truncate a half-promoted catalog.
 */
export async function awaitInflightSync(
  singleFlight: SingleFlightController,
  timeoutMs: number,
  pollMs = 250,
): Promise<"finished" | "timeout"> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!singleFlight.getInflight()) return "finished";
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return singleFlight.getInflight() ? "timeout" : "finished";
}
