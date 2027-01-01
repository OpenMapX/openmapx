/** The longest time a timer waits. A longer one fires at once. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * Calls `onDue` once, when the first of the deadlines still ahead of `now` has
 * passed, or earlier when it is further off than a timer waits. The caller
 * judges its items again then and waits for the next one. Returns how to stop
 * waiting.
 */
export function atNextDeadline(
  deadlinesMs: Iterable<number | undefined>,
  now: () => number,
  onDue: () => void,
): () => void {
  const nowMs = now();
  let next = Number.POSITIVE_INFINITY;
  for (const deadlineMs of deadlinesMs) {
    if (deadlineMs !== undefined && deadlineMs > nowMs && deadlineMs < next) next = deadlineMs;
  }
  if (next === Number.POSITIVE_INFINITY) return () => {};
  const timer = setTimeout(onDue, Math.min(next - nowMs, MAX_TIMER_MS));
  return () => clearTimeout(timer);
}
