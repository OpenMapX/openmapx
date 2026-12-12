import { snapshotContributors } from "@openmapx/mobility-core/contributors";
import { readBoundedResponseText } from "../../http/fetchJson";
import { urlCredentialsAsBasicAuth } from "../../http/url-credentials";
import { USER_AGENT } from "../../http/userAgent";
import {
  getOsmQueryEngineState,
  type OsmQueryEngineState,
  resolvePlatformEndpoint,
} from "../../utils/platform-endpoints";
import { overpassContributors } from "./contributors";
import {
  isOsmQueryEngineCoolingDown,
  markOsmQueryEngineUnavailable,
  type OverpassFallbackReason,
  publicOverpassHost,
  reportOverpassFallback,
} from "./fallback";
import type { OverpassResponse } from "./types";

export { setOverpassFallbackReporter } from "./fallback";

/** A redirect is a refusal to answer here, never evidence of an outage. */
class OverpassRedirectError extends Error {}

/** A 400: the query was refused. `regol` when regol-server said so (`X-OSM-Query-Engine`). */
class OverpassRefusedError extends Error {
  constructor(readonly regol: boolean) {
    super("Overpass API error: 400");
    this.name = "OverpassRefusedError";
  }
}

export class OverpassRateLimitError extends Error {
  constructor() {
    super("Overpass API rate limit exceeded");
    this.name = "OverpassRateLimitError";
  }
}

/**
 * The query ran out of the time or memory it asked for: the area holds too
 * much for it, and a smaller one may work. Overpass says so in the answer's
 * `remark`, not with a status.
 */
export class OverpassTimeoutError extends Error {
  constructor() {
    super("Overpass API query timed out");
    this.name = "OverpassTimeoutError";
  }
}

/**
 * The server would not run the query now, or did not answer: Overpass sends
 * 502, 503 or 504 when it is unavailable or too busy, and its dispatcher
 * refuses some queries with an error page instead (`duplicate_query`, while
 * the same query string runs or ran moments ago). A smaller area does not
 * help; trying again later may. `detail` is Overpass's own error text.
 */
export class OverpassUnavailableError extends Error {
  constructor(readonly detail?: string) {
    super(detail ? `Overpass API unavailable: ${detail}` : "Overpass API unavailable");
    this.name = "OverpassUnavailableError";
  }
}

/** `text` with its tags dropped, again until none is left: one pass can leave one (`<a<b>>`). */
function withoutTags(text: string): string {
  let previous: string;
  let current = text;
  do {
    previous = current;
    current = current.replace(/<[^<>]*>/g, "");
  } while (current !== previous);
  return current;
}

/**
 * The error text of the HTML page Overpass sends instead of the requested
 * JSON when it can't run a query, with HTTP 200: each
 * `<strong …>Error</strong>: …` paragraph, tags dropped and entities decoded.
 * Null when the body is no such page. The text is for an error message,
 * never HTML.
 */
function overpassErrorPageText(body: string): string | null {
  if (!/<html[\s>]/i.test(body)) return null;
  const errors = [...body.matchAll(/<strong[^>]*>\s*Error\s*<\/strong>\s*:?([\s\S]*?)<\/p>/gi)]
    .map((match) =>
      withoutTags(match[1] ?? "")
        .replace(/&(lt|gt|quot|apos|amp|#\d+);/g, (entity: string, name: string) => {
          const named: Record<string, string> = {
            lt: "<",
            gt: ">",
            quot: '"',
            apos: "'",
            amp: "&",
          };
          if (named[name] !== undefined) return named[name];
          // A number past the last code point stays as written.
          const code = Number(name.slice(1));
          return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
        })
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter(Boolean);
  return errors.length > 0 ? errors.join("; ") : null;
}

/**
 * What an error page says went wrong, as the error the caller gets: out of
 * time or memory as a timeout (a smaller area may work), the dispatcher's
 * rate limit as one, and the dispatcher refusing or failing to run the query
 * (`duplicate_query` among them) as unavailable. Anything else, a query
 * Overpass can't parse for one, keeps its text.
 */
function overpassErrorPageError(text: string): Error {
  if (/timed out|out of memory/i.test(text)) return new OverpassTimeoutError();
  if (/rate_limited/i.test(text)) return new OverpassRateLimitError();
  if (/Dispatcher|duplicate_query|runtime error/i.test(text)) {
    return new OverpassUnavailableError(text);
  }
  return new Error(`Overpass API error: ${text}`);
}

/**
 * How long to wait for an answer. Queries ask the server for 15–25 s; a busy
 * server can queue a query past that without answering at all.
 */
const OVERPASS_REQUEST_TIMEOUT_MS = 35_000;

/** Area queries answer a few MB at most; the ceiling stops a runaway answer from filling memory. */
const OVERPASS_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

interface OverpassQueryOptions {
  /** Caller cancellation, combined with the request deadline. */
  signal?: AbortSignal;
  /** Self-hosted queries only (nautical). */
  localOnly?: boolean;
}

/**
 * Unavailability of the hop itself (connection error, 502, 503, 504, 408 or
 * the hop's timeout), as opposed to an error page Overpass answered with.
 * These cool the hop down, a timeout only when the hop had its full time
 * (`hopTimeouts`); of the error pages only an outage page does (`isOutagePage`).
 */
const hopFailures = new WeakSet<object>();
/** The hop failures that were the hop running out of its time. */
const hopTimeouts = new WeakSet<object>();
function hopUnavailable(timedOut: boolean): OverpassUnavailableError {
  const error = new OverpassUnavailableError();
  hopFailures.add(error);
  if (timedOut) hopTimeouts.add(error);
  return error;
}

/**
 * The dispatcher's `duplicate_query` page: the server is up and already
 * running this very query. Other dispatcher or runtime-error pages (a dead
 * dispatcher, say) mean the engine can't answer, and count as an outage.
 */
function isBusyPage(error: unknown): boolean {
  return (
    error instanceof OverpassUnavailableError &&
    !hopFailures.has(error) &&
    /duplicate_query/i.test(error.message)
  );
}

/** An error page other than `duplicate_query` that says the engine can't run queries. */
function isOutagePage(error: unknown): boolean {
  return error instanceof OverpassUnavailableError && !hopFailures.has(error) && !isBusyPage(error);
}

/** A timeout error, from the hop's own deadline or a lower layer's. */
function isTimeout(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === "TimeoutError";
}

async function fetchOverpass(
  url: string,
  query: string,
  options: OverpassQueryOptions,
  timeoutMs: number,
): Promise<OverpassResponse> {
  // An operator's `https://user:pass@host` goes as Basic auth: fetch refuses
  // a URL carrying credentials and names the whole URL in its error.
  const target = urlCredentialsAsBasicAuth(url);
  const contributors = snapshotContributors(overpassContributors(target.url));
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new DOMException("Hop timed out", "TimeoutError")),
    timeoutMs,
  );
  const signal = options.signal
    ? AbortSignal.any([options.signal, deadline.signal])
    : deadline.signal;
  try {
    const res = await fetch(target.url, {
      method: "POST",
      redirect: "manual",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": USER_AGENT,
        ...(target.authorization ? { Authorization: target.authorization } : {}),
      },
      body: `data=${encodeURIComponent(query)}`,
      signal,
    }).catch((error: unknown) => {
      if (options.signal?.aborted) throw options.signal.reason;
      if ((error as { name?: string })?.name === "AbortError" && !deadline.signal.aborted)
        throw error;
      throw hopUnavailable(deadline.signal.aborted || isTimeout(error));
    });

    if (!res.ok) {
      // Do not wait for a streaming error body or let cleanup change the hop error.
      void res.body?.cancel().catch(() => {});
      if (res.status >= 300 && res.status < 400)
        throw new OverpassRedirectError(`Overpass API error: ${res.status}`);
      if (res.status === 429) throw new OverpassRateLimitError();
      if ([502, 503, 504, 408].includes(res.status)) throw hopUnavailable(false);
      if (res.status === 400)
        throw new OverpassRefusedError(res.headers.get("X-OSM-Query-Engine") === "regol-server");
      throw new Error(`Overpass API error: ${res.status}`);
    }

    // A 200 that isn't JSON is Overpass's error page, never a SyntaxError.
    const body = await readBoundedResponseText(res, OVERPASS_MAX_RESPONSE_BYTES, {
      label: "Overpass API response",
      signal,
    });
    let parsed: OverpassResponse;
    try {
      parsed = JSON.parse(body) as OverpassResponse;
    } catch {
      const text = overpassErrorPageText(body);
      throw text
        ? overpassErrorPageError(text)
        : new Error("Overpass API answered with a body that is neither JSON nor an error page");
    }
    return { ...parsed, contributors };
  } catch (err) {
    // A server that does not answer in time is as unavailable as one that
    // says it is too busy.
    if (options.signal?.aborted) throw options.signal.reason;
    if (hopFailures.has(err as object)) throw err;
    if (
      deadline.signal.aborted ||
      isTimeout(err) ||
      // The connection dropped while the body was read.
      err instanceof TypeError
    ) {
      throw hopUnavailable(deadline.signal.aborted || isTimeout(err));
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether an answer's remark says the query ran out of time or memory, in
 * which case its elements are only what was found before it stopped.
 */
export function isOverpassRuntimeLimit(remark: string | undefined): boolean {
  return /runtime error/i.test(remark ?? "") && /timed out|out of memory/i.test(remark ?? "");
}

/**
 * One deadline for a chain through self-hosted engines; each hop also keeps
 * its own 35 s cap. Without engines no chain deadline applies: the public
 * default and kumi each keep their 35 s, as before the engines existed.
 */
const OVERPASS_CHAIN_DEADLINE_MS = 45_000;

/** A place a query can go: a self-hosted engine (by service ID) or a public instance (by host). */
interface OverpassHop {
  id: string;
  url: string;
  local: boolean;
  skippedEngines?: string[];
}

const PUBLIC_HOPS: readonly OverpassHop[] = [
  { id: "overpass-api.de", url: "https://overpass-api.de", local: false },
  { id: "overpass.kumi.systems", url: "https://overpass.kumi.systems", local: false },
];

/**
 * Where a query goes, in order. With self-hosted engines: those not cooling
 * down, then, only when the switch is on and the caller allows it, the
 * public instances not cooling down. When every engine cools down, the query
 * goes straight to the public leg if it may, and otherwise to the first
 * engine only, so a hung engine costs its full wait once a minute, not on
 * every query; with nothing else left, the first engine is tried too.
 * Without engines the resolution is today's: the operator's `OVERPASS_URL`
 * or the public default, and kumi after the default only.
 */
function overpassChain(state: OsmQueryEngineState, localOnly: boolean): OverpassHop[] {
  if (state.engines.length > 0) {
    const local = state.engines.map(({ serviceId, url }) => ({ id: serviceId, url, local: true }));
    const hops: OverpassHop[] = [];
    let skippedEngines: string[] = [];
    for (const hop of local) {
      if (isOsmQueryEngineCoolingDown(hop.id, hop.url)) {
        skippedEngines.push(hop.id);
      } else {
        hops.push({ ...hop, skippedEngines });
        skippedEngines = [];
      }
    }
    if (!localOnly && state.allowPublicOverpass) {
      for (const hop of PUBLIC_HOPS) {
        if (isOsmQueryEngineCoolingDown(hop.id, hop.url)) continue;
        hops.push({ ...hop, skippedEngines });
        skippedEngines = [];
      }
    }
    const first = local[0];
    if (!hops.length && first) {
      // All locals are cooling. Only the engine we retry was not skipped.
      hops.push({ ...first, skippedEngines: skippedEngines.slice(1) });
    }
    return hops;
  }
  if (localOnly) return [];
  const endpoint = resolvePlatformEndpoint("overpass");
  if (!endpoint) return [];
  const hops = [{ id: new URL(endpoint.url).hostname, url: endpoint.url, local: false }];
  return endpoint.source === "default" ? [...hops, ...PUBLIC_HOPS.slice(1)] : hops;
}

/**
 * Why `error` from `hop` lets the query move to `next`, or null when it
 * must not: unavailable and rate-limited move on; a busy dispatcher (the
 * `duplicate_query` page) only to another local engine; a 400 only when regol-server refused the query and
 * `next` is local Overpass. Redirects also stay local. None of these starts the
 * public leg. A 200 with a remark is an answer, and a timeout page or the
 * caller's abort is no reason to ask elsewhere.
 */
function fallbackReason(error: unknown, next: OverpassHop): OverpassFallbackReason | null {
  if (error instanceof OverpassUnavailableError) {
    return isBusyPage(error) && !next.local ? null : "unavailable";
  }
  if (error instanceof OverpassRateLimitError) return "rate-limited";
  if (error instanceof OverpassRedirectError) return next.local ? "redirect" : null;
  if (
    error instanceof OverpassRefusedError &&
    error.regol &&
    next.local &&
    next.id === "overpass"
  ) {
    return "unsupported-query";
  }
  return null;
}

/**
 * Execute an Overpass QL query along the engine chain (`overpassChain`) and
 * return the first answer. A hop that is unavailable cools down for 60 s,
 * unless it timed out on a budget the chain deadline had cut short; each
 * move to the next hop is reported. When no hop answers, the last error is
 * thrown, and `localOnly` without engines throws without a request.
 */
export async function overpassQuery(
  query: string,
  options: OverpassQueryOptions = {},
): Promise<OverpassResponse> {
  options.signal?.throwIfAborted();
  const initial = getOsmQueryEngineState();
  const hops = overpassChain(initial, options.localOnly === true);
  if (hops.length === 0) throw new OverpassUnavailableError();
  const deadline = initial.engines.length ? Date.now() + OVERPASS_CHAIN_DEADLINE_MS : Infinity;
  // A busy local engine or redirect rules out the public leg for the whole query.
  let localOnlyNow = false;
  let previous: { id: string; reason: OverpassFallbackReason; error: unknown } | undefined;
  for (const [index, hop] of hops.entries()) {
    const isPublic = publicOverpassHost(hop.url) !== null;
    if (isPublic && (options.localOnly || !getOsmQueryEngineState().allowPublicOverpass)) {
      throw previous?.error ?? new OverpassUnavailableError();
    }
    if (previous) reportOverpassFallback(previous.id, hop.id, previous.reason);
    for (const id of hop.skippedEngines ?? []) reportOverpassFallback(id, hop.id, "cooldown");
    // Reporting calls application code. Recheck after it, with no callbacks or
    // awaits between the decision and dispatch.
    if (isPublic && !getOsmQueryEngineState().allowPublicOverpass) {
      throw previous?.error ?? new OverpassUnavailableError();
    }
    const budget = Math.min(OVERPASS_REQUEST_TIMEOUT_MS, deadline - Date.now());
    try {
      return await fetchOverpass(`${hop.url}/api/interpreter`, query, options, budget);
    } catch (error) {
      options.signal?.throwIfAborted();
      const cutShort = budget < OVERPASS_REQUEST_TIMEOUT_MS && hopTimeouts.has(error as object);
      if ((hopFailures.has(error as object) && !cutShort) || isOutagePage(error)) {
        // The operator-only path never consults cooldowns and may carry credentials.
        if (initial.engines.length) markOsmQueryEngineUnavailable(hop.id, hop.url);
      }
      // Only local Overpass may retry a query refused by regol, exactly once.
      if (previous?.reason === "unsupported-query") throw error;
      const next = hops[index + 1];
      const reason = next ? fallbackReason(error, next) : null;
      if (!next || !reason || (localOnlyNow && !next.local) || Date.now() >= deadline) throw error;
      if (reason === "redirect" || isBusyPage(error)) {
        localOnlyNow = true;
      }
      previous = { id: hop.id, reason, error };
    }
  }
  throw new OverpassUnavailableError();
}

/**
 * Like `overpassQuery` but returns `fallback` on any error instead of throwing.
 * Useful for optional/fallback data sources where failure is acceptable.
 */
export async function overpassQuerySafe<T>(
  query: string,
  fallback: T,
  options: OverpassQueryOptions = {},
): Promise<OverpassResponse | T> {
  try {
    return await overpassQuery(query, options);
  } catch {
    return fallback;
  }
}
