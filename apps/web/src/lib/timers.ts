/**
 * Managed browser timer utilities with explicit cancellation handles.
 *
 * Components and app pages import these (or the React hooks in `@/hooks/useTimers`)
 * instead of calling raw `setTimeout`, `setInterval`, or `requestAnimationFrame`,
 * ensuring timers are cleaned up and don't leak across unmounts or rapid updates.
 */

export interface ManagedTimeout {
  schedule(callback: () => void, delayMs: number): void;
  cancel(): void;
  isPending(): boolean;
}

export function createManagedTimeout(): ManagedTimeout {
  let id: ReturnType<typeof setTimeout> | null = null;
  return {
    schedule(callback, delayMs) {
      if (id !== null) clearTimeout(id);
      id = setTimeout(() => {
        id = null;
        callback();
      }, delayMs);
    },
    cancel() {
      if (id !== null) {
        clearTimeout(id);
        id = null;
      }
    },
    isPending() {
      return id !== null;
    },
  };
}

export interface ManagedAnimationFrame {
  schedule(callback: () => void): void;
  scheduleIfIdle(callback: () => void): void;
  cancel(): void;
  isPending(): boolean;
}

export function createManagedAnimationFrame(): ManagedAnimationFrame {
  let id: number | null = null;
  return {
    schedule(callback) {
      if (id !== null) cancelAnimationFrame(id);
      id = requestAnimationFrame(() => {
        id = null;
        callback();
      });
    },
    scheduleIfIdle(callback) {
      if (id !== null) return;
      id = requestAnimationFrame(() => {
        id = null;
        callback();
      });
    },
    cancel() {
      if (id !== null) {
        cancelAnimationFrame(id);
        id = null;
      }
    },
    isPending() {
      return id !== null;
    },
  };
}

export interface AnimationFrameCoalescer<T> {
  /**
   * Run `callback(value)` immediately when idle (leading edge), and coalesce
   * any subsequent calls arriving before the next animation frame so at most
   * one trailing call runs per frame with the latest value.
   */
  schedule(value: T): void;
  /** Cancel any active frame window and discard a queued trailing value. */
  cancel(): void;
}

export function createAnimationFrameCoalescer<T>(
  callback: (value: T) => void,
): AnimationFrameCoalescer<T> {
  let id: number | null = null;
  let hasPending = false;
  let pendingValue: T | undefined;

  const flush = () => {
    id = null;
    if (!hasPending) return;
    const next = pendingValue as T;
    hasPending = false;
    pendingValue = undefined;
    id = requestAnimationFrame(flush);
    callback(next);
  };

  return {
    schedule(value) {
      if (typeof requestAnimationFrame !== "function") {
        callback(value);
        return;
      }
      if (id === null) {
        id = requestAnimationFrame(flush);
        callback(value);
        return;
      }
      pendingValue = value;
      hasPending = true;
    },
    cancel() {
      if (id !== null) {
        cancelAnimationFrame(id);
        id = null;
      }
      hasPending = false;
      pendingValue = undefined;
    },
  };
}

/** Resolve after `delayMs`, or reject immediately when `signal` aborts. */
export function sleepWithSignal(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Resolve after `delayMs`, resolving early (without rejecting) if `signal` aborts. */
export function waitMs(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Revoke a temporary object URL after the browser has initiated a download. */
export function scheduleObjectUrlRevoke(url: string, delayMs = 60_000): void {
  setTimeout(() => URL.revokeObjectURL(url), delayMs);
}
