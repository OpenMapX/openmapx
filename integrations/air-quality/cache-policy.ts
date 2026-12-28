import { createHash } from "node:crypto";

import type {
  AirQualityCurrentResponse,
  AirQualityForecastResponse,
  AirQualityStandardId,
} from "@openmapx/air-quality";
import {
  ProviderCancelledError,
  type UpstreamCacheRead,
  type UpstreamRuntime,
} from "@openmapx/integration-framework";

import type { AirQualityPreflight } from "./orchestrator.js";

export const CANONICAL_POINT_CACHE_TTL = {
  softMs: 5 * 60_000,
  hardMs: 15 * 60_000,
  staleIfErrorMs: 3 * 60 * 60_000,
} as const;

export type CanonicalPointResponse = AirQualityCurrentResponse | AirQualityForecastResponse;

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("base64url");
}

export function canonicalPointCacheKey(input: {
  mode: "current" | "forecast";
  /** Digest of everything the caller asked for, so the key never contains raw coordinates. */
  queryHash: string;
  localStandardId: AirQualityStandardId | null;
  localStandardRevision: string | null;
  providersPolicyExcluded: readonly string[];
  providerOrigins: AirQualityPreflight["providerOrigins"];
}): string {
  return `air-quality:${input.mode}:v2:${digest({
    queryHash: input.queryHash,
    localStandardId: input.localStandardId,
    localStandardRevision: input.localStandardRevision,
    providersPolicyExcluded: [...input.providersPolicyExcluded].sort(),
    providerOrigins: input.providerOrigins,
  })}`;
}

export async function readCanonicalPointCache<T extends CanonicalPointResponse>(
  runtime: UpstreamRuntime | undefined,
  key: string,
): Promise<UpstreamCacheRead<T>> {
  if (!runtime) return { state: "miss" };
  try {
    return await runtime.read<T>(key);
  } catch {
    return { state: "miss", diagnostic: "store_unavailable" };
  }
}

export async function writeCanonicalPointCache<T extends CanonicalPointResponse>(
  runtime: UpstreamRuntime | undefined,
  key: string,
  value: T,
): Promise<void> {
  if (!runtime) return;
  await runtime.write(key, value, CANONICAL_POINT_CACHE_TTL).catch(() => undefined);
}

const DEFAULT_MAX_IN_FLIGHT = 1_024;

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new ProviderCancelledError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new ProviderCancelledError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Bounded per-service singleflight coalescer keyed by canonical cache key.
 * Waiters race their own AbortSignal against the shared work so one caller's
 * cancellation never aborts sibling waiters.
 */
export function createSingleflight<T>(maxEntries = DEFAULT_MAX_IN_FLIGHT) {
  const inFlight = new Map<string, Promise<T>>();

  return {
    run(key: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      if (signal?.aborted) {
        return Promise.reject(signal.reason ?? new ProviderCancelledError());
      }
      const existing = inFlight.get(key);
      if (existing) {
        return awaitWithSignal(existing, signal);
      }
      if (inFlight.size >= maxEntries) {
        return awaitWithSignal(Promise.resolve().then(fn), signal);
      }
      const shared = Promise.resolve()
        .then(fn)
        .finally(() => {
          if (inFlight.get(key) === shared) inFlight.delete(key);
        });
      // Prevent unhandledRejection when all waiters abort before the shared fetch settles.
      void shared.catch(() => undefined);
      inFlight.set(key, shared);
      return awaitWithSignal(shared, signal);
    },
  };
}
