/**
 * The API server's clock as this client last measured it.
 *
 * Some answers carry server-clock deadlines (an opening-hours verdict's
 * `validUntil`). Comparing them with the device clock turns any skew between
 * the two into a wrong verdict: a device a minute ahead discards every fresh
 * verdict, one behind keeps stale ones. The client therefore reads the
 * server's time from the `Date` header of answers that were just produced,
 * and compares deadlines with `serverNow()` instead of `Date.now()`.
 */

interface Measurement {
  /** Server time minus device wall-clock time at the measurement. */
  offsetMs: number;
  /** Server time at the measurement, advanced below by the monotonic clock. */
  serverAtMs: number;
  /** `performance.now()` at the measurement; undefined without a monotonic clock. */
  monotonicAtMs: number | undefined;
}

/** Shifts smaller than this are measurement noise (`Date` has whole seconds). */
const NOTIFY_THRESHOLD_MS = 1_000;

let measurement: Measurement | undefined;
const listeners = new Set<() => void>();

function monotonicNow(): number | undefined {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : undefined;
}

/**
 * Milliseconds since the epoch on the server's clock, as last measured; the
 * device clock until a measurement exists.
 *
 * Two estimates follow the measurement: the device wall clock plus the
 * measured offset, and the server time then plus the monotonic time since.
 * They agree until a clock jumps. A device clock corrected after the
 * measurement moves only the first; a device asleep can pause the monotonic
 * clock and hold back only the second. The later of the two is taken, which
 * is right in both cases, and otherwise errs towards expiring a verdict early
 * (shown as unknown) rather than keeping a stale one, until the next answer
 * measures again.
 */
export function serverNow(): number {
  const wall = Date.now();
  if (!measurement) return wall;
  const byWallClock = wall + measurement.offsetMs;
  const monotonic = monotonicNow();
  if (monotonic === undefined || measurement.monotonicAtMs === undefined) return byWallClock;
  return Math.max(byWallClock, measurement.serverAtMs + (monotonic - measurement.monotonicAtMs));
}

/**
 * Records the server clock from a response that came straight from the
 * server. Only `no-store` answers qualify: no HTTP or service-worker cache
 * keeps them, so their `Date` is the moment the server answered, not the
 * moment an older copy was stored. `Date` has one-second resolution and is
 * truncated, so the midpoint of that second is taken, against the midpoint of
 * the round trip on this device.
 */
export function observeServerClock(
  headers: Pick<Headers, "get">,
  sentAt: number,
  receivedAt: number,
): void {
  const cacheControl = headers.get("cache-control");
  if (!cacheControl || !/(?:^|,)\s*no-store\s*(?:,|$)/i.test(cacheControl)) return;
  const date = headers.get("date");
  const serverSecond = date ? Date.parse(date) : Number.NaN;
  if (!Number.isFinite(serverSecond) || receivedAt < sentAt) return;
  const before = serverNow();
  const serverAtMs = serverSecond + 500;
  const monotonic = monotonicNow();
  measurement = {
    offsetMs: Math.round(serverAtMs - (sentAt + receivedAt) / 2),
    serverAtMs: serverAtMs + (Date.now() - receivedAt) + (receivedAt - sentAt) / 2,
    monotonicAtMs: monotonic,
  };
  if (Math.abs(serverNow() - before) >= NOTIFY_THRESHOLD_MS) {
    for (const listener of listeners) listener();
  }
}

/**
 * Calls `listener` when a measurement moves `serverNow()` noticeably, so
 * mounted consumers re-judge deadlines at once rather than at their next tick.
 * Returns the unsubscribe function.
 */
export function subscribeServerClock(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Test seam: forget the measurement and listeners. */
export function resetServerClockForTests(): void {
  measurement = undefined;
  listeners.clear();
}
