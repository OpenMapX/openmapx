import type { CatalogPinSet } from "@openmapx/core/catalog-pins/types";
import type { JobStageStatus } from "@openmapx/core/jobs";
import type { JOB_STAGE_NAMES } from "@openmapx/db-schema";
import type { TransitousLock, TransitSource } from "@openmapx/transitous-core";

import type { DatasetMetadata, StateStore } from "../../state.js";
import type { MotisOperationsPolicy } from "./operations-profile.js";
import type { OperatorFeedRelayStore } from "./operator-feed-relay.js";
import type { TransitousScriptRunner } from "./script-runner.js";
import type { MotisSlotLayout } from "./slot-state.js";

export type { TransitSource };

export interface FeedDownloadFailure {
  /** The source's id. The regions of a country can repeat it. */
  id: string;
  region: string;
  country: string;
  url: string;
  message: string;
}

/** The database refuses a stage row outside these sets. */
export type StageStatus = JobStageStatus;

export type StageName = (typeof JOB_STAGE_NAMES)[number];

export interface StageResult {
  stage: StageName;
  status: StageStatus;
  /** ISO 8601 */
  startedAt: string;
  /** ISO 8601 */
  finishedAt: string;
  durationMs: number;
  /** Short human-readable summary. */
  message?: string;
  error?: { message: string; stack?: string };
  /** Small JSON payload (e.g. feed counts). */
  artifacts?: Record<string, unknown>;
}

export type CommandRunner = (
  command: string,
  args: string[],
  opts: { cwd?: string; stdio?: "inherit" | "pipe" },
) => Promise<void>;

export interface JobLogger {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (msg: string) => void;
}

/**
 * Per-feed entry surfaced by the filter stage and consumed by fetch / gc.
 * The parseFailure marker is materialised as a FeedDownloadFailure in the
 * filter stage's artifacts so downstream stages can treat it uniformly.
 */
export interface FeedFileEntry {
  id: string;
  country: string;
  path: string;
  url: string;
  activeScheduleSources: Array<{
    /** Normalized source identifier used for failure accounting, e.g. `de_delfi`. */
    id: string;
    /** Lifecycle identity, stable within the pinned catalog/overlay. */
    sourceId: string;
    region: string;
    name: string;
    format: "gtfs" | "netex";
    origin: "catalog" | "operator";
    originUrl?: string;
    license?: Record<string, unknown>;
  }>;
  parseFailure?: FeedDownloadFailure;
}

/**
 * Mutable scratch carried between stages. Stages read upstream artifacts from
 * here rather than from `StageResult.artifacts` (which is JSON-serialised for
 * persistence). Keep this as small as possible — only what cross-stage
 * coordination genuinely needs.
 */
export interface JobState {
  catalogDir?: string;
  gtfsDir?: string;
  downloadsDir?: string;
  feedFiles?: FeedFileEntry[];
  selectedFeedFiles?: FeedFileEntry[];
  requestedCount?: number;
  selectedCount?: number;
  skippedCount?: number;
  /** Mtime snapshot taken before fetch so partial-success bookkeeping works. */
  preFetchMtimes?: Map<string, number>;
  fetchFailures?: FeedDownloadFailure[];
  operatorMetadataDir?: string;
  /** Set of `<id>` (lowercased) the catalog expects to see on disk. */
  expectedFeedIds?: Set<string>;
  /** Datasets reported to the caller — populated by gc on success / fetch on partial. */
  downloaded?: DatasetMetadata[];
  /** When non-zero some fetches succeeded but others did not. */
  partialSuccess?: boolean;
  proxyTransaction?: ProxyTransactionState;
  /** The request the staging container was started with; motis-health waits for it. */
  stagingRequest?: string;
  /** Set before staging is asked to start, so a failed run stops it even when the start timed out. */
  stagingStarted?: boolean;
  /** The catalog lock prepare enforced; the capability snapshot records it. */
  transitousLock?: TransitousLock;
  catalogPins?: CatalogPinSet;
  gbfsCompilation?: {
    output: string;
    healthy: number;
    failed: number;
    registrySha256: string;
  };
}

export interface ProxyTransactionState {
  epoch: string;
  activeConfigPath: string;
  activeVarsPath: string;
  previousConfig: { existed: boolean; text: string };
  previousVars: { existed: boolean; text: string };
  candidateConfig: string;
  candidateVars: string;
  phase: "staged" | "committed" | "rolled-back";
}

export interface JobContext {
  executionContext?: import("../execution/runtime.js").DataExecutionContext;
  /** Full Update's committed download, when the refresh included streets. */
  refreshStreet?: { filename: string; sourceIdentity: string };
  reviewedCatalog?: import("./catalog-selection.js").ReviewedCatalogSelection;
  /** ULID/UUID */
  jobId: string;
  /** Absolute path, typically `infra/docker/data`. */
  dataDir: string;
  /** `<dataDir>/.transitous-catalog` */
  catalogDir: string;
  /** `<dataDir>/.transitous-downloads` */
  downloadsDir: string;
  /** `<dataDir>/gtfs` — also the Transitous build output (`out/` symlinks here). */
  outDir: string;
  /**
   * The inactive slot, `<dataDir>/motis/slots/<A|B>`: assemble-staging builds
   * the candidate here, the `motis-staging` container imports and serves it
   * while the `staging` alias names it, and promote points `live` at it.
   */
  motisStagingDataDir: string;
  /** `<dataDir>/motis/live`, the alias of the active slot the primary serves. */
  motisDataDir: string;
  /** `TRANSITOUS_COUNTRIES` filter, lowercased + deduplicated. */
  countries: string[];
  /** Acquisition mode (default `mirror`). Selects the pipeline's stage list. */
  source: TransitSource;
  /** Explicit deployment policy; empty regional scope is never interpreted as planet. */
  operationsPolicy: MotisOperationsPolicy;
  slotLayout: MotisSlotLayout;
  /** Mirror-mode: base URL of Transitous's published artifacts. */
  artifactBaseUrl?: string;
  /** Mirror-mode: per-archive downloader (default curlAtomicWithResult); injected by tests. */
  artifactDownloader?: (url: string, dest: string) => Promise<void>;
  /** Mirror-mode: URL the live MOTIS config's RT feeds are rewritten to (our proxy). */
  feedProxyUrl?: string;
  logger: JobLogger;
  abortSignal: AbortSignal;
  /** Persistence hook — called as each stage completes. */
  onStageComplete: (result: StageResult) => Promise<void>;
  /** Runtime knobs used by the stages but not visible to callers. */
  runner: CommandRunner;
  /**
   * Dispatches one upstream Transitous script to the private runner. Kept
   * separate from `runner` because third-party Python must never execute in
   * this process: `runner` covers first-party commands only.
   */
  runScript: TransitousScriptRunner;
  now: () => string;
  store: StateStore;
  transitousRepoUrl?: string;
  apiKeysPath?: string;
  feedsOverlayPath?: string;
  /** Process-local one-run acquisition relay; Track 4 may inject a private-network base URL. */
  operatorFeedRelay: OperatorFeedRelayStore;
  /**
   * Build from the operations agent's proposed pin instead of the pin in
   * effect. Used by the auto-bump cron to validate a candidate catalog ref in
   * the staging slot before approving it. Defaults to false.
   */
  useProposedLock?: boolean;
  /** Scratch state passed between stages. */
  state: JobState;
}

export type StageFn = (ctx: JobContext) => Promise<StageResult>;
