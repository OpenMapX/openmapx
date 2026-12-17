import { randomUUID } from "node:crypto";
import type {
  Logger,
  ProviderHealthFailureOutcome,
  ProviderHealthHandle,
  ProviderHealthSnapshot,
} from "@openmapx/integration-framework";
import type Redis from "ioredis";

export interface ProviderHealthCall {
  outcome: "ok" | "error";
  at: string;
  latencyMs: number;
}

export interface ProviderHealthState {
  schema: 2;
  state: "healthy" | "degraded" | "open";
  successCount: number;
  failureCount: number;
  countedFailureCount: number;
  consecutiveSuccesses: number;
  consecutiveFailures: number;
  reopenCount: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastFailureOutcome: ProviderHealthFailureOutcome | null;
  lastOperatorMessage: string | null;
  emaLatencyMs: number;
  window: ProviderHealthCall[];
  retryAt: string | null;
}

/** A stored record as operators see it, without claiming a half-open probe. */
export interface ProviderHealthObservation extends Omit<ProviderHealthState, "state"> {
  /**
   * The circuit state the next request meets. An open circuit whose cooldown
   * has ended is `half-open`: the next request is a trial probe.
   */
  state: ProviderHealthSnapshot["state"];
  windowFailureRate: number | null;
}

export interface ProviderHealthOptions {
  redis: Redis;
  log?: Logger;
  windowSize?: number;
  minSampleSize?: number;
  degradedFailureRate?: number;
  openFailureRate?: number;
  emaAlpha?: number;
  ttlSeconds?: number;
  cooldownsMs?: readonly number[];
  halfOpenLeaseMs?: number;
  now?: () => number;
}

export type ProviderHealthPeekStatus =
  | "observed"
  | "unobserved"
  | "invalid-record"
  | "store-unavailable";

export interface ProviderHealthPeek {
  providerId: string;
  status: ProviderHealthPeekStatus;
  snapshot?: ProviderHealthSnapshot;
}

const REDIS_PREFIX = "provider:health:";
const PROBE_PREFIX = "provider:health-probe:";
const DEFAULT_COOLDOWNS_MS = [5, 10, 20, 40, 60].map((minutes) => minutes * 60_000);
const MESSAGE_LIMIT = 200;
const COUNTED_OUTCOMES = new Set<ProviderHealthFailureOutcome>([
  "timeout",
  "connection",
  "upstream_5xx",
  "auth",
  "invalid_payload",
]);

/** Atomic state transition; the second key owns the half-open lease. */
const HEALTH_SCRIPT = `
local key = KEYS[1]
local probeKey = KEYS[2]
local op = ARGV[1]
local outcome = ARGV[2]
local latency = tonumber(ARGV[3])
local nowIso = ARGV[4]
local message = ARGV[6]
local windowSize = tonumber(ARGV[7])
local minSamples = tonumber(ARGV[8])
local degradedRate = tonumber(ARGV[9])
local openRate = tonumber(ARGV[10])
local alpha = tonumber(ARGV[11])
local ttl = tonumber(ARGV[12])
local cooldowns = cjson.decode(ARGV[13])
local counted = ARGV[14] == '1'

local raw = redis.call('GET', key)
local s
if raw then s = cjson.decode(raw) end
if (not s) or s.schema ~= 2 then
  s = { schema=2, state='healthy', successCount=0, failureCount=0,
    countedFailureCount=0, consecutiveSuccesses=0, consecutiveFailures=0,
    reopenCount=0, emaLatencyMs=0, window={} }
end
if s.window == nil then s.window = {} end
if s.emaLatencyMs == 0 then s.emaLatencyMs = latency
else s.emaLatencyMs = alpha * latency + (1-alpha) * s.emaLatencyMs end

if op == 'success' then
  s.successCount = s.successCount + 1
  s.consecutiveSuccesses = s.consecutiveSuccesses + 1
  s.consecutiveFailures = 0
  s.lastSuccessAt = nowIso
  table.insert(s.window, {outcome='ok', at=nowIso, latencyMs=latency})
  if s.state == 'open' then s.state = 'degraded'; s.retryAt = cjson.null end
  if s.consecutiveSuccesses >= 3 then
    s.state = 'healthy'; s.reopenCount = 0; s.retryAt = cjson.null
  end
else
  s.failureCount = s.failureCount + 1
  s.lastFailureAt = nowIso
  s.lastFailureOutcome = outcome
  s.lastOperatorMessage = message
  if counted then
    s.countedFailureCount = s.countedFailureCount + 1
    s.consecutiveFailures = s.consecutiveFailures + 1
    s.consecutiveSuccesses = 0
    table.insert(s.window, {outcome='error', at=nowIso, latencyMs=latency})
    local failures = 0
    for i=1,#s.window do if s.window[i].outcome == 'error' then failures=failures+1 end end
    local rate = #s.window > 0 and failures/#s.window or 0
    local shouldOpen = ARGV[15] == '1' or s.consecutiveFailures >= 5 or (#s.window >= minSamples and rate > openRate)
    if shouldOpen then
      if s.state == 'open' then s.reopenCount = s.reopenCount + 1 end
      local idx = math.min(s.reopenCount + 1, #cooldowns)
      s.state = 'open'
      s.retryAt = cooldowns[idx]
    elseif s.consecutiveFailures >= 2 or (#s.window >= 4 and rate >= degradedRate) then
      s.state = 'degraded'
    end
  end
end

while #s.window > windowSize do table.remove(s.window, 1) end
redis.call('DEL', probeKey)
local encoded = cjson.encode(s)
redis.call('SET', key, encoded, 'EX', ttl)
return encoded
`;

/** Delete the half-open lease only while it still holds the caller's token. */
const RELEASE_PROBE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`;

interface RedisWithCommand extends Redis {
  providerHealthTransition(key: string, probeKey: string, ...args: string[]): Promise<string>;
  providerHealthReleaseProbe(probeKey: string, token: string): Promise<number>;
}

function ensureCommandRegistered(redis: Redis): RedisWithCommand {
  const candidate = redis as RedisWithCommand;
  if (typeof candidate.providerHealthTransition !== "function") {
    redis.defineCommand("providerHealthTransition", { numberOfKeys: 2, lua: HEALTH_SCRIPT });
  }
  if (typeof candidate.providerHealthReleaseProbe !== "function") {
    redis.defineCommand("providerHealthReleaseProbe", {
      numberOfKeys: 1,
      lua: RELEASE_PROBE_SCRIPT,
    });
  }
  return candidate;
}

function keyFor(providerId: string): string {
  return `${REDIS_PREFIX}${providerId}`;
}

function probeKeyFor(providerId: string): string {
  return `${PROBE_PREFIX}${providerId}`;
}

function failureRate(state: ProviderHealthState): number | null {
  if (state.window.length === 0) return null;
  return state.window.filter((call) => call.outcome === "error").length / state.window.length;
}

export function observeProviderHealth(
  stored: ProviderHealthState,
  now: number,
): ProviderHealthObservation {
  const retryAtMs = stored.retryAt ? Date.parse(stored.retryAt) : Number.NaN;
  const cooldownEnded = Number.isFinite(retryAtMs) && retryAtMs <= now;
  return {
    ...stored,
    state: stored.state === "open" && cooldownEnded ? "half-open" : stored.state,
    windowFailureRate: failureRate(stored),
  };
}

function emptySnapshot(diagnostic?: ProviderHealthSnapshot["diagnostic"]): ProviderHealthSnapshot {
  return {
    state: "healthy",
    successCount: 0,
    failureCount: 0,
    countedFailureCount: 0,
    consecutiveSuccesses: 0,
    consecutiveFailures: 0,
    windowFailureRate: null,
    emaLatencyMs: 0,
    lastSuccessAt: null,
    lastFailureAt: null,
    lastFailureOutcome: null,
    lastOperatorMessage: null,
    retryAt: null,
    ownsHalfOpenProbe: false,
    ...(diagnostic ? { diagnostic } : {}),
  };
}

function parseState(raw: string): ProviderHealthState | null {
  try {
    const state = JSON.parse(raw) as ProviderHealthState;
    // The Lua transition round-trips state through cjson, which encodes an empty
    // table as {} rather than []. Treat only that exact shape as an empty window.
    const window: unknown = state.window;
    if (
      typeof window === "object" &&
      window !== null &&
      !Array.isArray(window) &&
      Object.keys(window).length === 0
    )
      state.window = [];
    return state.schema === 2 && Array.isArray(state.window) ? state : null;
  } catch {
    return null;
  }
}

function snapshotFromStored(stored: ProviderHealthState): ProviderHealthSnapshot {
  return {
    state: stored.state,
    successCount: stored.successCount,
    failureCount: stored.failureCount,
    countedFailureCount: stored.countedFailureCount,
    consecutiveSuccesses: stored.consecutiveSuccesses,
    consecutiveFailures: stored.consecutiveFailures,
    windowFailureRate: failureRate(stored),
    emaLatencyMs: stored.emaLatencyMs,
    lastSuccessAt: stored.lastSuccessAt ?? null,
    lastFailureAt: stored.lastFailureAt ?? null,
    lastFailureOutcome: stored.lastFailureOutcome ?? null,
    lastOperatorMessage: stored.lastOperatorMessage ?? null,
    retryAt: stored.retryAt ?? null,
    ownsHalfOpenProbe: false,
  };
}

export class ProviderHealth implements ProviderHealthHandle {
  private readonly redis: RedisWithCommand;
  private readonly log?: Logger;
  private readonly windowSize: number;
  private readonly minSampleSize: number;
  private readonly degradedFailureRate: number;
  private readonly openFailureRate: number;
  private readonly emaAlpha: number;
  private readonly ttlSeconds: number;
  private readonly cooldownsMs: readonly number[];
  private readonly halfOpenLeaseMs: number;
  private readonly now: () => number;
  /** Half-open leases this instance claimed, by provider, with their owner tokens. */
  private readonly heldProbes = new Map<string, string>();

  private constructor(options: ProviderHealthOptions) {
    this.redis = ensureCommandRegistered(options.redis);
    this.log = options.log;
    this.windowSize = options.windowSize ?? 100;
    this.minSampleSize = options.minSampleSize ?? 10;
    this.degradedFailureRate = options.degradedFailureRate ?? 0.25;
    this.openFailureRate = options.openFailureRate ?? 0.5;
    this.emaAlpha = options.emaAlpha ?? 0.2;
    this.ttlSeconds = options.ttlSeconds ?? 60 * 60 * 24 * 30;
    this.cooldownsMs = options.cooldownsMs ?? DEFAULT_COOLDOWNS_MS;
    this.halfOpenLeaseMs = options.halfOpenLeaseMs ?? 30_000;
    this.now = options.now ?? Date.now;
  }

  static async init(options: ProviderHealthOptions): Promise<ProviderHealth> {
    return new ProviderHealth(options);
  }

  private async transition(
    providerId: string,
    op: "success" | "failure",
    latencyMs: number,
    outcome: ProviderHealthFailureOutcome | "",
    operatorMessage: string,
    openImmediately = false,
  ): Promise<void> {
    const at = this.now();
    // The transition deletes the lease; any token this instance held is spent.
    this.heldProbes.delete(providerId);
    try {
      await this.redis.providerHealthTransition(
        keyFor(providerId),
        probeKeyFor(providerId),
        op,
        outcome,
        String(Math.max(0, Math.round(latencyMs))),
        new Date(at).toISOString(),
        String(at),
        operatorMessage.slice(0, MESSAGE_LIMIT),
        String(this.windowSize),
        String(this.minSampleSize),
        String(this.degradedFailureRate),
        String(this.openFailureRate),
        String(this.emaAlpha),
        String(this.ttlSeconds),
        JSON.stringify(this.cooldownsMs.map((duration) => new Date(at + duration).toISOString())),
        COUNTED_OUTCOMES.has(outcome as ProviderHealthFailureOutcome) ? "1" : "0",
        openImmediately ? "1" : "0",
      );
    } catch (error) {
      this.log?.warn(
        `[provider-health] failed to record ${op} for ${providerId}: ${(error as Error).message}`,
      );
    }
  }

  async recordSuccess(providerId: string, latencyMs: number): Promise<void> {
    await this.transition(providerId, "success", latencyMs, "", "");
  }

  async recordFailure(
    providerId: string,
    latencyMs: number,
    outcome: ProviderHealthFailureOutcome,
    operatorMessage = "",
    openImmediately = false,
  ): Promise<void> {
    // A cancellation says nothing about the provider. Recording it would bump
    // the failure count, hide the last real error and skew latency, so it never
    // reaches the stored state; a cancelled probe uses releaseProbe instead.
    if (outcome === "caller_cancelled") return;
    await this.transition(
      providerId,
      "failure",
      latencyMs,
      outcome,
      operatorMessage,
      openImmediately,
    );
  }

  heldProbe(providerId: string): string | undefined {
    return this.heldProbes.get(providerId);
  }

  /**
   * Give up a half-open lease without recording an outcome, as when the probe
   * call was cancelled, so the next request can probe at once. The lease is
   * deleted only while it still holds this token, never another owner's.
   */
  async releaseProbe(providerId: string, probeToken: string): Promise<void> {
    if (this.heldProbes.get(providerId) === probeToken) this.heldProbes.delete(providerId);
    try {
      await this.redis.providerHealthReleaseProbe(probeKeyFor(providerId), probeToken);
    } catch (error) {
      this.log?.warn(
        `[provider-health] failed to release the probe lease for ${providerId}: ${(error as Error).message}`,
      );
    }
  }

  async getSnapshot(providerId: string): Promise<ProviderHealthSnapshot> {
    let raw: string | null;
    try {
      raw = await this.redis.get(keyFor(providerId));
    } catch {
      return emptySnapshot("store_unavailable");
    }
    if (!raw) return emptySnapshot();
    const stored = parseState(raw);
    if (!stored) return emptySnapshot("invalid_record");
    let state: ProviderHealthSnapshot["state"] = stored.state;
    let ownsHalfOpenProbe = false;
    const retryAtMs = stored.retryAt ? Date.parse(stored.retryAt) : Number.NaN;
    if (stored.state === "open" && Number.isFinite(retryAtMs) && retryAtMs <= this.now()) {
      try {
        const token = randomUUID();
        ownsHalfOpenProbe =
          (await this.redis.set(
            probeKeyFor(providerId),
            token,
            "PX",
            this.halfOpenLeaseMs,
            "NX",
          )) === "OK";
        if (ownsHalfOpenProbe) this.heldProbes.set(providerId, token);
        state = ownsHalfOpenProbe ? "half-open" : "open";
      } catch {
        return emptySnapshot("store_unavailable");
      }
    }
    return {
      state,
      successCount: stored.successCount,
      failureCount: stored.failureCount,
      countedFailureCount: stored.countedFailureCount,
      consecutiveSuccesses: stored.consecutiveSuccesses,
      consecutiveFailures: stored.consecutiveFailures,
      windowFailureRate: failureRate(stored),
      emaLatencyMs: stored.emaLatencyMs,
      lastSuccessAt: stored.lastSuccessAt ?? null,
      lastFailureAt: stored.lastFailureAt ?? null,
      lastFailureOutcome: stored.lastFailureOutcome ?? null,
      lastOperatorMessage: stored.lastOperatorMessage ?? null,
      retryAt: stored.retryAt ?? null,
      ownsHalfOpenProbe,
    };
  }

  /**
   * Read a bounded batch of provider records without changing circuit state.
   * In particular this never calls `getSnapshot`, which may acquire a
   * half-open probe lease after a cooldown. Dashboard reads are observations,
   * not health checks.
   */
  async peekMany(providerIds: readonly string[]): Promise<Map<string, ProviderHealthPeek>> {
    const ids = [...new Set(providerIds)]
      .filter((id) => /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(id))
      .slice(0, 500);
    const result = new Map<string, ProviderHealthPeek>();
    if (ids.length === 0) return result;
    const keys = ids.map(keyFor);
    let values: Array<string | null>;
    try {
      values = await this.redis.mget(...keys);
    } catch {
      for (const providerId of ids) {
        result.set(providerId, { providerId, status: "store-unavailable" });
      }
      return result;
    }
    for (const [index, providerId] of ids.entries()) {
      const raw = values[index];
      if (!raw) {
        result.set(providerId, { providerId, status: "unobserved" });
        continue;
      }
      const stored = parseState(raw);
      if (
        !stored ||
        !["healthy", "degraded", "open"].includes(stored.state) ||
        [
          stored.successCount,
          stored.failureCount,
          stored.countedFailureCount,
          stored.consecutiveSuccesses,
          stored.consecutiveFailures,
          stored.emaLatencyMs,
        ].some((value) => !Number.isFinite(value) || value < 0) ||
        !stored.window.every(
          (call) => call && (call.outcome === "ok" || call.outcome === "error"),
        ) ||
        [stored.lastSuccessAt, stored.lastFailureAt, stored.retryAt].some(
          (at) => at !== null && (typeof at !== "string" || !Number.isFinite(Date.parse(at))),
        ) ||
        (stored.lastOperatorMessage !== null && typeof stored.lastOperatorMessage !== "string")
      ) {
        result.set(providerId, { providerId, status: "invalid-record" });
        continue;
      }
      result.set(providerId, {
        providerId,
        status: "observed",
        snapshot: snapshotFromStored(stored),
      });
    }
    return result;
  }

  async isHealthy(providerId: string): Promise<boolean> {
    const snapshot = await this.getSnapshot(providerId);
    return snapshot.state !== "open" || snapshot.ownsHalfOpenProbe;
  }

  async getState(providerId: string): Promise<ProviderHealthObservation | null> {
    try {
      const raw = await this.redis.get(keyFor(providerId));
      if (!raw) return null;
      const state = parseState(raw);
      return state ? observeProviderHealth(state, this.now()) : null;
    } catch {
      return null;
    }
  }

  async getAll(): Promise<Record<string, ProviderHealthObservation>> {
    const keys: string[] = [];
    let cursor = "0";
    do {
      const [next, batch] = await this.redis.scan(
        cursor,
        "MATCH",
        `${REDIS_PREFIX}*`,
        "COUNT",
        200,
      );
      cursor = next;
      keys.push(...batch);
    } while (cursor !== "0");
    if (keys.length === 0) return {};
    keys.sort();
    const values = await this.redis.mget(...keys);
    const result: Record<string, ProviderHealthObservation> = {};
    const now = this.now();
    for (const [index, key] of keys.entries()) {
      const raw = values[index];
      if (!raw) continue;
      const state = parseState(raw);
      if (state) result[key.slice(REDIS_PREFIX.length)] = observeProviderHealth(state, now);
    }
    return result;
  }

  async reset(providerId: string): Promise<void> {
    await this.redis.del(keyFor(providerId), probeKeyFor(providerId));
  }

  close(): void {}
}
