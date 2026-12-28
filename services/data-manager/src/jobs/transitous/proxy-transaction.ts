import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { appliedHardlinkEntries, applyHardlinkPlan } from "@openmapx/hardlinks";
import {
  type FeedProxyVars,
  normalizeFeedProxyVars,
  renderFeedProxyNginxConfig,
} from "@openmapx/motis-feed-proxy-config";
import z from "zod/v4";
import { atomicWriteFileSync } from "../../utils/atomic-write.js";
import {
  CANDIDATE_MANIFEST_FILENAME,
  CANDIDATE_PROXY_DIRNAME,
  verifyCandidateManifestAsync,
} from "./candidate.js";
import { assertTransitForward, preserveTransitPending, publishTransitChange } from "./owned-ops.js";
import { motisSlotPaths, readMotisSlotState } from "./slot-state.js";
import type { JobContext, ProxyTransactionState, StageFn, StageResult } from "./types.js";

export const ACTIVE_PROXY_ROOT_DIRNAME = "motis-feed-proxy";
const CONFIG_RELATIVE_PATH = join("conf", "default.conf");
const VARS_FILENAME = "feed-proxy-vars.json";

function readOptional(path: string): { existed: boolean; text: string } {
  return existsSync(path)
    ? { existed: true, text: readFileSync(path, "utf-8") }
    : { existed: false, text: "" };
}

/** The configuration and its variables hold the feeds' upstream credentials. */
function writeProxyFile(path: string, text: string): void {
  atomicWriteFileSync(path, text, {
    durability: "full",
    mode: 0o600,
    createParentDirectory: true,
  });
}

function restore(path: string, previous: { existed: boolean; text: string }): void {
  if (previous.existed) writeProxyFile(path, previous.text);
  else rmSync(path, { force: true });
}

function parseVars(text: string, label: string): FeedProxyVars {
  if (!text.trim()) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`${label} is malformed JSON: ${(error as Error).message}`);
  }
  return normalizeFeedProxyVars(value);
}

/**
 * Merge the live (`current`) and candidate feed-proxy route maps into the union
 * the shared nginx serves during the staging overlap window.
 *
 * Candidate-only routes are added; current-only routes stay live for the
 * still-running primary; a route present in both takes the CANDIDATE value.
 * When a feed's upstream changed (e.g. a rotated `de-CallaBike` key or URL) the
 * primary keeps the same `/feed/<id>` location — now pointing at the refreshed
 * upstream for the same logical feed, which is what it wants, since the old
 * value is the stale one. This mirrors upstream Transitous (re-render + reload
 * of the one config); the difference is the pipeline still restores the exact
 * previous bytes on any failure downstream, so a bad candidate self-heals.
 *
 * (Earlier this refused a changed route and asked for a "two-slot proxy host"
 * that was never built, which failed the whole pipeline closed whenever any
 * feed rotated its credentials.)
 */
function mergeFeedProxyVars(current: FeedProxyVars, candidate: FeedProxyVars): FeedProxyVars {
  return { ...current, ...candidate };
}

const FEED_PROXY_DATA_TYPE = "motis-feed-proxy-config";

/**
 * Re-establish the hardlink from the pipeline-written `conf/` producer dir to
 * the dir the feed-proxy container actually mounts (`motis-feed-proxy-config/`).
 *
 * The container mounts a *hardlinked copy* of the producer dir, not the producer
 * dir itself. Atomic replacement gives each new config a fresh
 * inode, orphaning the previously-linked copy — so without re-linking here nginx
 * keeps serving the stale config no matter how often we `nginx -s reload`. This
 * repairs the link (linkFileAt atomically replaces a stale inode) before every
 * reload request. The generated plan lives in the host's configuration
 * generation, which this container cannot read; the entries come from the
 * data root, where every plan application records them. Best-effort: with no
 * recorded entry (dev/test hosts, or a data root last linked before entries
 * were recorded) it's a no-op.
 */
function relinkFeedProxyConfig(dataDir: string): void {
  const entries = appliedHardlinkEntries(dataDir).filter(
    (entry) => entry.dataType === FEED_PROXY_DATA_TYPE,
  );
  if (entries.length === 0) return;
  // prune: false — never delete container-side files (e.g. an operator resolver
  // drop-in); we only need the config file itself re-pointed at the fresh inode.
  applyHardlinkPlan(entries, { rootDir: dataDir, prune: false });
}

/** Where data-manager asks the feed proxy's entrypoint to reload, and reads its answer. */
const CONTROL_DIRNAME = join(ACTIVE_PROXY_ROOT_DIRNAME, "control");
const RELOAD_REQUEST = join(CONTROL_DIRNAME, "reload.request");
const RELOAD_BUDGET_MS = 2 * 60_000;
const reloadResultSchema = z.object({
  version: z.literal(1),
  id: z.string(),
  digest: z.string(),
  outcome: z.enum(["reloaded", "invalid", "stale", "reload_failed"]),
});

const digestOf = (config: string) => createHash("sha256").update(config).digest("hex");

/** Hands the bytes of the active configuration, `config`, to the feed proxy. Its
 * answer names the returned id. */
function requestFeedProxyReload(dataDir: string, config: string): { id: string; digest: string } {
  relinkFeedProxyConfig(dataDir);
  const id = randomUUID().replaceAll("-", ""),
    digest = digestOf(config);
  atomicWriteFileSync(join(dataDir, RELOAD_REQUEST), `${id} ${digest}\n`, {
    durability: "full",
    createParentDirectory: true,
  });
  return { id, digest };
}

/**
 * Asks the feed proxy to load `config`, the bytes just written to its active
 * configuration. Its entrypoint (services/motis-feed-proxy/scripts/
 * openmapx-entrypoint.sh) checks that it sees exactly these bytes, validates
 * them with `nginx -t` and reloads only when they are valid: nginx keeps
 * serving the previous configuration otherwise, and this throws.
 */
export async function reloadFeedProxy(
  ctx: Pick<JobContext, "dataDir" | "abortSignal" | "executionContext">,
  config: string,
): Promise<void> {
  const { id, digest } = await publishTransitChange(ctx, () =>
    requestFeedProxyReload(ctx.dataDir, config),
  );
  const deadline = Date.now() + RELOAD_BUDGET_MS;
  for (;;) {
    ctx.abortSignal.throwIfAborted();
    let result: z.infer<typeof reloadResultSchema> | null = null;
    try {
      result = reloadResultSchema.parse(
        JSON.parse(readFileSync(join(ctx.dataDir, CONTROL_DIRNAME, "reload.result"), "utf-8")),
      );
    } catch {
      /* Not answered yet. */
    }
    if (result?.id === id) {
      if (result.outcome === "reloaded" && result.digest === digest) return;
      throw new Error(`feed proxy did not reload: ${result.outcome}`);
    }
    if (Date.now() >= deadline) throw new Error("feed proxy did not answer the reload request");
    await delay(500, undefined, { signal: ctx.abortSignal });
  }
}

/**
 * Gives the feed proxy the routes of the recorded slot after a transit job
 * died. The job may have left the routes of both slots active, or those of a
 * candidate that never became the recorded slot. Each slot keeps the files it
 * was activated with; one without them, as on a first import, changes nothing.
 * A reload is only requested for bytes the last request did not name, so that
 * a repeated attempt does not reload again.
 */
export function settleFeedProxy(dataDir: string): void {
  const record = readMotisSlotState(dataDir);
  if (!record) return;
  const activated = join(motisSlotPaths(dataDir).slots[record.activeSlot], CANDIDATE_PROXY_DIRNAME),
    config = readOptional(join(activated, CONFIG_RELATIVE_PATH)),
    vars = readOptional(join(activated, VARS_FILENAME));
  if (!config.existed || !vars.existed) return;
  let changed = false;
  for (const [name, { text }] of [
    [CONFIG_RELATIVE_PATH, config],
    [VARS_FILENAME, vars],
  ] as const) {
    const path = join(dataDir, ACTIVE_PROXY_ROOT_DIRNAME, name),
      active = readOptional(path);
    if (active.existed && active.text === text) continue;
    writeProxyFile(path, text);
    changed = true;
  }
  const requested = readOptional(join(dataDir, RELOAD_REQUEST)).text.trim().split(" ")[1];
  if (changed || requested !== digestOf(config.text)) requestFeedProxyReload(dataDir, config.text);
}

/**
 * Puts the previous files back and has the proxy load them. With no previous
 * configuration there is nothing to load: the files are removed and nginx
 * keeps what it runs until its next start, as before this transaction.
 */
async function restoreAndReload(ctx: JobContext, state: ProxyTransactionState): Promise<void> {
  await publishTransitChange(ctx, async () => {
    restore(state.activeConfigPath, state.previousConfig);
    await assertTransitForward(ctx);
    restore(state.activeVarsPath, state.previousVars);
  });
  if (state.previousConfig.existed) await reloadFeedProxy(ctx, state.previousConfig.text);
  state.phase = "rolled-back";
}

export async function rollbackProxyTransaction(ctx: JobContext): Promise<void> {
  const state = ctx.state.proxyTransaction;
  if (state?.phase !== "staged") return;
  await restoreAndReload(ctx, state);
}

/** Prune old routes only after the promoted primary passed its post-activation gate. */
export async function commitProxyTransaction(ctx: JobContext): Promise<void> {
  const state = ctx.state.proxyTransaction;
  if (state?.phase !== "staged") return;
  try {
    await assertTransitForward(ctx);
    await publishTransitChange(ctx, async () => {
      writeProxyFile(state.activeConfigPath, state.candidateConfig);
      await assertTransitForward(ctx);
      writeProxyFile(state.activeVarsPath, state.candidateVars);
    });
    await reloadFeedProxy(ctx, state.candidateConfig);
    state.phase = "committed";
  } catch (error) {
    preserveTransitPending(ctx, error);
    await restoreAndReload(ctx, state);
    throw new Error(
      `feed-proxy commit failed and previous routing was restored: ${(error as Error).message}`,
    );
  }
}

/** Activate an old+candidate route union while staging imports and probes. */
export const run: StageFn = async (ctx) => {
  const startedAt = ctx.now();
  const start = Date.now();
  const finish = (
    status: StageResult["status"],
    message: string,
    artifacts?: Record<string, unknown>,
  ): StageResult => ({
    stage: "stage-proxy",
    status,
    startedAt,
    finishedAt: ctx.now(),
    durationMs: Date.now() - start,
    message,
    artifacts,
  });
  try {
    if (!existsSync(join(ctx.motisStagingDataDir, CANDIDATE_MANIFEST_FILENAME))) {
      return finish("skipped", "no assembled MOTIS candidate; feed-proxy transaction not needed");
    }
    const manifest = await verifyCandidateManifestAsync(ctx.motisStagingDataDir, ctx.abortSignal);
    const candidateRoot = join(ctx.motisStagingDataDir, CANDIDATE_PROXY_DIRNAME);
    const candidateConfigPath = join(candidateRoot, CONFIG_RELATIVE_PATH);
    const candidateVarsPath = join(candidateRoot, VARS_FILENAME);
    const candidateConfig = readFileSync(candidateConfigPath, "utf-8");
    const candidateVars = readFileSync(candidateVarsPath, "utf-8");
    const candidate = parseVars(candidateVars, candidateVarsPath);

    const activeRoot = join(ctx.dataDir, ACTIVE_PROXY_ROOT_DIRNAME);
    const activeConfigPath = join(activeRoot, CONFIG_RELATIVE_PATH);
    const activeVarsPath = join(activeRoot, VARS_FILENAME);
    const previousConfig = readOptional(activeConfigPath);
    const previousVars = readOptional(activeVarsPath);
    const current = parseVars(previousVars.text, activeVarsPath);
    const union = mergeFeedProxyVars(current, candidate);
    const unionConfig = renderFeedProxyNginxConfig(union);
    const unionVars = `${JSON.stringify(Object.fromEntries(Object.entries(union).sort(([a], [b]) => a.localeCompare(b))), null, 2)}\n`;
    const state: ProxyTransactionState = {
      epoch: manifest.epoch,
      activeConfigPath,
      activeVarsPath,
      previousConfig,
      previousVars,
      candidateConfig,
      candidateVars,
      phase: "staged",
    };
    ctx.state.proxyTransaction = state;
    try {
      await assertTransitForward(ctx);
      await publishTransitChange(ctx, async () => {
        writeProxyFile(activeConfigPath, unionConfig);
        await assertTransitForward(ctx);
        writeProxyFile(activeVarsPath, unionVars);
      });
      await reloadFeedProxy(ctx, unionConfig);
    } catch (error) {
      preserveTransitPending(ctx, error);
      await restoreAndReload(ctx, state);
      throw new Error(
        `feed-proxy activation failed and previous routing was restored: ${(error as Error).message}`,
      );
    }
    return finish("succeeded", `staged feed-proxy union for candidate ${manifest.epoch}`, {
      candidateEpoch: manifest.epoch,
      previousEntries: Object.keys(current).length,
      candidateEntries: Object.keys(candidate).length,
      activeEntries: Object.keys(union).length,
    });
  } catch (error) {
    preserveTransitPending(ctx, error);
    return finish("failed", (error as Error).message, { rollback: true });
  }
};
