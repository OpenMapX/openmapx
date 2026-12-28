import { privateFeedHostAllowlist, safeFetchJson } from "@openmapx/core/server";
import {
  type CacheWriter,
  captureCacheWriter,
  type IntegrationContext,
} from "@openmapx/integration-framework";
import { parseGofsDiscovery } from "@openmapx/mobility-formats";
import { applyGofsAuth, type GofsFetchJson } from "./feed.js";
import supplement from "./systems.supplement.json" with { type: "json" };
import type { GofsAuth, GofsFeedConfig } from "./types.js";

/**
 * MobilityData's GOFS registry — the GBFS-style `systems.json`. Tracked from
 * `main` rather than pinned: probe-before-offer already contains the blast
 * radius of a bad row, and pinning would mean a release for every new system.
 */
const UPSTREAM_URL = "https://raw.githubusercontent.com/MobilityData/GOFS/main/systems.json";
const CATALOG_CACHE_KEY = "gofs:catalog:upstream";
const probeCacheKey = ({ id, auth }: CatalogEntry) =>
  `gofs:probe:v2:${id}:${auth ? "keyed" : "anon"}`;
const CATALOG_TTL_SECONDS = 6 * 3600;
const PROBE_TTL_SECONDS = 3600;
const UPSTREAM_FETCH_TIMEOUT_MS = 10_000;
export const FEED_PROBE_TIMEOUT_MS = 10_000;
/** How long a feed that did not answer in time is left alone before it is asked again. */
export const FEED_RETRY_DELAY_MS = 60_000;
/** Ceiling on a warm-cache lookup during boot so a slow Redis never stalls startup. */
export const CACHE_BOOT_READ_TIMEOUT_MS = 50;

export interface ResolveFeedsOptions {
  signal?: AbortSignal;
  probeTimeoutMs?: number;
  upstreamTimeoutMs?: number;
  /**
   * Invoked as soon as each usable feed resolves so healthy feeds do not wait behind slow siblings.
   * A feed that runs into its timeout is asked again until it answers, so it can arrive here after
   * `resolveFeeds` has settled.
   */
  onFeedResolved?: (entry: CatalogEntry) => void;
}

export interface CachedFeedsResult {
  feeds: CatalogEntry[];
  /** True when the upstream catalog (if enabled) and every candidate's probe verdict came from cache. */
  complete: boolean;
}

function createTimedSignal(
  timeoutMs: number,
  parent?: AbortSignal,
): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  if (parent?.aborted) {
    controller.abort(parent.reason);
    return { signal: controller.signal, dispose: () => {} };
  }
  const onParentAbort = () => controller.abort(parent?.reason);
  parent?.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new Error(`GOFS request timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParentAbort);
    },
  };
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason ?? new Error("Aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("Aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/** The registry's own column names, which are human-readable and space-separated. */
interface UpstreamSystem {
  "Country Code"?: string;
  Name?: string;
  Location?: string;
  "Access Information"?: string | null;
  URL?: string;
  "Supported Versions"?: unknown;
}

export type CatalogOrigin = "upstream" | "supplement" | "operator";
export type CatalogStatus = "live" | "credential-required" | "unavailable";

export interface CatalogEntry extends GofsFeedConfig {
  origin: CatalogOrigin;
  countryCode?: string;
  location?: string;
  /** Where to go to obtain access, for feeds that need a credential. */
  accessInformation?: string;
  status: CatalogStatus;
}

/**
 * Feeds we ship named support for that require a credential, bound to the
 * `dataSources[].sourceId` their key composes against and to the auth scheme
 * they expect. Adding another named keyed feed is a row here plus a manifest
 * data source, a credential field and its privacy strings.
 *
 * `id` is the slug the catalog derives from the registry's `Name` column, so
 * a match here activates automatically when the entry appears upstream.
 */
export const KEYED_FEEDS: ReadonlyArray<{
  id: string;
  sourceId: string;
  /** The manifest's secret config key that holds the feed's credential. */
  credentialKey: string;
  auth: { kind: "header" | "query"; name: string };
}> = [
  {
    id: "taxi-montreal",
    sourceId: "ca-taxi-montreal",
    credentialKey: "caTaxiMontrealApiKey",
    auth: { kind: "header", name: "X-API-KEY" },
  },
];

/** Generic slots so an operator can key a feed we do not ship support for. */
const CUSTOM_SLOTS: readonly number[] = [1, 2, 3];

/** `Freebee Miami Beach` → `freebee-miami-beach`. */
function slugify(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function isUsableUrl(value: string | undefined): value is string {
  if (!value) return false;
  // The registry uses "forthcoming" as a placeholder for a system that has
  // committed to publishing but has not yet.
  return /^https?:\/\//.test(value);
}

function toEntry(system: UpstreamSystem, origin: CatalogOrigin): CatalogEntry | null {
  const name = system.Name?.trim();
  if (!name || !isUsableUrl(system.URL)) return null;
  return {
    id: slugify(name),
    name,
    url: system.URL,
    origin,
    countryCode: system["Country Code"] ?? undefined,
    location: system.Location ?? undefined,
    accessInformation: system["Access Information"] ?? undefined,
    status: "unavailable",
  };
}

/**
 * Read a stored credential. Secrets declared `x-openmapx-secret` in the
 * manifest are vault-backed but arrive decrypted on `ctx.config`, the same way
 * `bike-sharing` reads its per-source keys. Saving one in admin reloads the
 * integration, so a new key takes effect without a restart.
 */
function credential(ctx: IntegrationContext, key: string): string | undefined {
  const value = ctx.config[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** The credential for a named keyed feed, when the operator has stored one. */
function namedAuth(ctx: IntegrationContext, id: string): GofsAuth | undefined {
  const keyed = KEYED_FEEDS.find((f) => f.id === id);
  if (!keyed) return undefined;
  const value = credential(ctx, keyed.credentialKey);
  if (!value) return undefined;
  return { kind: keyed.auth.kind, name: keyed.auth.name, value };
}

/**
 * The credential for an operator feed bound to a generic slot. The slot's auth
 * scheme lives in the plain `feeds[]` entry — a header name is not a secret —
 * while only the key itself goes to the vault.
 */
function slotAuth(ctx: IntegrationContext, entry: Record<string, unknown>): GofsAuth | undefined {
  const slot = entry.credentialSlot;
  if (typeof slot !== "number" || !CUSTOM_SLOTS.includes(slot)) return undefined;
  const value = credential(ctx, `gofsCustom${slot}ApiKey`);
  if (!value) return undefined;
  const kind = entry.authKind === "query" ? "query" : "header";
  const name =
    typeof entry.authParam === "string" && entry.authParam.trim()
      ? entry.authParam.trim()
      : "X-API-KEY";
  return { kind, name, value };
}

function readOperatorFeeds(ctx: IntegrationContext): CatalogEntry[] {
  const raw = ctx.config.feeds;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    if (typeof entry !== "object" || entry === null) return [];
    const record = entry as Record<string, unknown>;
    const { id, name, url } = record;
    if (typeof id !== "string" || !id || typeof url !== "string" || !isUsableUrl(url)) return [];
    return [
      {
        id,
        name: typeof name === "string" && name ? name : id,
        url,
        auth: slotAuth(ctx, record),
        origin: "operator" as const,
        status: "unavailable" as const,
      },
    ];
  });
}

function statusFromError(err: unknown): CatalogStatus {
  const status = (err as { status?: number })?.status;
  const message = err instanceof Error ? err.message : String(err);
  // A registry entry that answers with an auth challenge is a real feed we
  // simply cannot read yet — surface it with its access link rather than
  // hiding it, so an operator can go and get a key.
  if (status === 401 || status === 403 || /\b40[13]\b/.test(message)) {
    return "credential-required";
  }
  return "unavailable";
}

export function createGofsCatalog(ctx: IntegrationContext, fetchJson?: GofsFetchJson) {
  // Named `doFetch`, not `fetch`: shadowing the global would both confuse
  // readers and hide the module's raw fetch calls from `pnpm check-provider-http`.
  // Redirects are pinned to the target host whenever the request carries a
  // credential header: `safeFetchJson` forwards headers across hops, so a 302
  // from an otherwise-trusted feed would hand its API key to whatever host the
  // `Location` names. Same guard as the feed client's fetcher.
  const doFetch: GofsFetchJson = (url, headers, options) =>
    fetchJson
      ? fetchJson(url, headers, options)
      : safeFetchJson(url, {
          headers,
          signal: options?.signal,
          timeoutMs: options?.timeoutMs,
          // The catalog and its system feeds are feed downloads.
          allowPrivateHosts: privateFeedHostAllowlist(),
          allowedRedirectHosts:
            headers && Object.keys(headers).length > 0 ? [new URL(url).hostname] : undefined,
        });

  // The cache is an optimisation, not a dependency. A Redis outage must read as
  // a miss and fall through to a live fetch — treating it as an error would
  // silently empty the whole catalog, which is exactly what happened the first
  // time this ran against a host with Redis down.
  async function cacheGet<T>(key: string): Promise<T | null> {
    try {
      return await ctx.cache.get<T>(key);
    } catch {
      return null;
    }
  }

  async function cacheSet(
    writer: CacheWriter,
    key: string,
    value: unknown,
    ttlSeconds: number,
  ): Promise<void> {
    try {
      await writer.set(key, value, ttlSeconds);
    } catch {
      // Nothing to do: the value was still computed and returned to the caller.
    }
  }

  async function loadUpstream(
    signal?: AbortSignal,
    timeoutMs = UPSTREAM_FETCH_TIMEOUT_MS,
  ): Promise<CatalogEntry[]> {
    if (ctx.config.useUpstreamCatalog === false || signal?.aborted) return [];
    const cached = await cacheGet<UpstreamSystem[]>(CATALOG_CACHE_KEY);
    if (signal?.aborted) return [];
    if (cached) return cached.flatMap((s) => toEntry(s, "upstream") ?? []);
    const writer = await captureCacheWriter(ctx.cache);
    if (signal?.aborted) return [];
    const timed = createTimedSignal(timeoutMs, signal);
    try {
      const systems =
        (
          (await raceWithSignal(
            doFetch(UPSTREAM_URL, undefined, { signal: timed.signal, timeoutMs }),
            timed.signal,
          )) as { systems?: UpstreamSystem[] }
        )?.systems ?? [];
      if (signal?.aborted) return [];
      await cacheSet(writer, CATALOG_CACHE_KEY, systems, CATALOG_TTL_SECONDS);
      return systems.flatMap((s) => toEntry(s, "upstream") ?? []);
    } catch (err) {
      if (signal?.aborted) return [];
      // A registry outage must not take out the operator's own feeds.
      ctx.log.warn(
        "GOFS upstream catalog unavailable",
        err instanceof Error ? err.message : String(err),
      );
      return [];
    } finally {
      timed.dispose();
    }
  }

  function loadSupplement(): CatalogEntry[] {
    const systems = (supplement as { systems?: UpstreamSystem[] }).systems ?? [];
    return systems.flatMap((s) => toEntry(s, "supplement") ?? []);
  }

  /**
   * Fetch an entry's discovery document to decide whether it is worth
   * offering. Cached, so a dead or key-gated feed is not re-probed per request.
   *
   * The cache key includes whether a credential is present, so storing a key
   * for a feed that previously answered 401 re-probes immediately instead of
   * being shadowed by the cached rejection for the rest of the TTL.
   */
  async function probe(
    entry: CatalogEntry,
    signal?: AbortSignal,
    timeoutMs = FEED_PROBE_TIMEOUT_MS,
    onFeedResolved?: (entry: CatalogEntry) => void,
  ): Promise<CatalogEntry> {
    if (signal?.aborted) return { ...entry, status: "unavailable" };
    const key = probeCacheKey(entry);
    const cached = await cacheGet<CatalogStatus>(key);
    if (signal?.aborted) return { ...entry, status: "unavailable" };
    if (cached) {
      const resolved = { ...entry, status: cached };
      if (cached !== "unavailable") onFeedResolved?.(resolved);
      return resolved;
    }

    const writer = await captureCacheWriter(ctx.cache);
    if (signal?.aborted) return { ...entry, status: "unavailable" };
    const timed = createTimedSignal(timeoutMs, signal);
    let status: CatalogStatus;
    try {
      const { url, headers } = applyGofsAuth(entry.url, entry.auth);
      const doc = await raceWithSignal(
        doFetch(url, headers, { signal: timed.signal, timeoutMs }),
        timed.signal,
      );
      status = parseGofsDiscovery(doc).length > 0 ? "live" : "unavailable";
    } catch (err) {
      if (signal?.aborted) return { ...entry, status: "unavailable" };
      if (timed.signal.aborted) {
        // Slow is not dead, so there is no verdict to remember.
        if (onFeedResolved) {
          const cancelRetry = () => clearTimeout(retry);
          const retry = setTimeout(() => {
            signal?.removeEventListener("abort", cancelRetry);
            probe(entry, signal, timeoutMs, onFeedResolved).catch((error) =>
              ctx.log.warn(
                `GOFS feed ${entry.id} could not be added`,
                error instanceof Error ? error.message : String(error),
              ),
            );
          }, FEED_RETRY_DELAY_MS);
          retry.unref?.();
          signal?.addEventListener("abort", cancelRetry, { once: true });
        }
        return { ...entry, status: "unavailable" };
      }
      status = statusFromError(err);
    } finally {
      timed.dispose();
    }
    if (signal?.aborted) return { ...entry, status: "unavailable" };
    await cacheSet(writer, key, status, PROBE_TTL_SECONDS);
    const resolved = { ...entry, status };
    if (status !== "unavailable") onFeedResolved?.(resolved);
    return resolved;
  }

  function mergeEntries(upstream: CatalogEntry[]): CatalogEntry[] {
    const byId = new Map<string, CatalogEntry>();
    for (const entry of [...upstream, ...loadSupplement()]) {
      // Registry and supplement entries pick up a credential when we ship
      // named support for that feed and the operator has stored a key.
      byId.set(entry.id, { ...entry, auth: namedAuth(ctx, entry.id) });
    }
    for (const entry of readOperatorFeeds(ctx)) byId.set(entry.id, entry);
    return [...byId.values()].map((entry, priority) => ({ ...entry, priority }));
  }

  /**
   * Read already-cached catalog and probe verdicts within a tight time budget,
   * touching no external network. Allows warm-cache restarts to register every
   * feed synchronously inside `setup()` with zero cold-start window.
   */
  async function resolveCachedFeeds(options?: {
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<CachedFeedsResult> {
    const signal = options?.signal;
    if (signal?.aborted) return { feeds: [], complete: false };
    const timeoutMs = options?.timeoutMs ?? CACHE_BOOT_READ_TIMEOUT_MS;
    const deadlineAt = Date.now() + timeoutMs;

    const boundedCacheGet = async <T>(
      key: string,
    ): Promise<{ ok: true; value: T | null } | { ok: false }> => {
      if (signal?.aborted) return { ok: false };
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) return { ok: false };
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          cacheGet<T>(key).then((value) => ({ ok: true as const, value })),
          new Promise<{ ok: false }>((resolve) => {
            timer = setTimeout(() => resolve({ ok: false }), remaining);
            timer.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };

    let upstream: CatalogEntry[] = [];
    if (ctx.config.useUpstreamCatalog !== false) {
      const upstreamRes = await boundedCacheGet<UpstreamSystem[]>(CATALOG_CACHE_KEY);
      if (!upstreamRes.ok || !upstreamRes.value) return { feeds: [], complete: false };
      upstream = upstreamRes.value.flatMap((s) => toEntry(s, "upstream") ?? []);
    }

    const candidates = mergeEntries(upstream);
    if (candidates.length === 0) return { feeds: [], complete: true };

    const verdicts = await Promise.all(
      candidates.map((entry) => boundedCacheGet<CatalogStatus>(probeCacheKey(entry))),
    );
    if (signal?.aborted) return { feeds: [], complete: false };

    let complete = true;
    const feeds: CatalogEntry[] = [];
    for (let i = 0; i < candidates.length; i++) {
      const entry = candidates[i];
      const verdict = verdicts[i];
      if (!entry || !verdict?.ok || !verdict.value) {
        complete = false;
        continue;
      }
      if (verdict.value !== "unavailable") {
        feeds.push({ ...entry, status: verdict.value });
      }
    }
    return { feeds, complete };
  }

  /**
   * Merge the three sources, later origins winning on id collision, then probe
   * everything concurrently with a bounded per-feed timeout so one hung host
   * never discards healthy feeds. Operator entries win because they are the
   * only way to point at a private or keyed deployment.
   */
  async function resolveFeeds(options?: ResolveFeedsOptions): Promise<CatalogEntry[]> {
    const signal = options?.signal;
    if (signal?.aborted) return [];
    const candidates = mergeEntries(await loadUpstream(signal, options?.upstreamTimeoutMs));
    if (signal?.aborted) return [];

    const results = await Promise.allSettled(
      candidates.map((entry) =>
        probe(entry, signal, options?.probeTimeoutMs, options?.onFeedResolved),
      ),
    );
    if (signal?.aborted) return [];
    const resolved: CatalogEntry[] = [];
    for (const result of results) {
      if (result.status === "fulfilled" && result.value.status !== "unavailable") {
        resolved.push(result.value);
      }
    }
    return resolved;
  }

  return { resolveFeeds, resolveCachedFeeds };
}
