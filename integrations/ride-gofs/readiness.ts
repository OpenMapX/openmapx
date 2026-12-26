/**
 * Coordinates cold-start requests in `ride-hailing` with `ride-gofs`'s
 * background catalog hydration so requests arriving right after startup wait
 * briefly for live GOFS feeds instead of seeing an empty list, while failing
 * open cleanly if upstreams are slow or unreachable.
 */
export const DEFAULT_GOFS_HYDRATION_WAIT_MS = 2_500;

let activeToken: symbol | null = null;
let activeHydration: Promise<void> | null = null;

/** Track the active generation's initial background hydration; returns a clear handle. */
export function trackGofsHydration(promise: Promise<void>): () => void {
  const token = Symbol("gofs-hydration");
  const settled = promise.then(
    () => undefined,
    () => undefined,
  );
  activeToken = token;
  activeHydration = settled;
  const clear = () => {
    if (activeToken === token) {
      activeToken = null;
      activeHydration = null;
    }
  };
  void settled.finally(clear);
  return clear;
}

export function hasPendingGofsHydration(): boolean {
  return activeHydration !== null;
}

/**
 * Wait for the active generation's initial cold-start hydration to finish,
 * bounded by `timeoutMs` and optional caller `signal`. Fails open on timeout
 * or upstream errors; rethrows only when the caller's `signal` aborts.
 */
export async function waitForGofsHydration(options?: {
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<void> {
  const pending = activeHydration;
  if (!pending) return;
  const signal = options?.signal;
  if (signal?.aborted) throw signal.reason ?? new Error("Aborted");
  const timeoutMs = options?.timeoutMs ?? DEFAULT_GOFS_HYDRATION_WAIT_MS;
  if (timeoutMs <= 0) return;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      onAbort = () => reject(signal?.reason ?? new Error("Aborted"));
      signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
      void pending.then(resolve, resolve);
    });
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}
