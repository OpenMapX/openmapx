import { useEffect, useMemo, useReducer } from "react";
import { atNextDeadline } from "../utils/atNextDeadline";

/**
 * The items whose deadline has not passed, each dropped when it does, whether
 * or not anything newer arrives. The same list comes back while all of it
 * holds. `deadlineOf` and `now` must be stable, and on the same clock.
 */
export function useUnexpired<T>(
  items: readonly T[],
  deadlineOf: (item: T) => number | undefined,
  now: () => number,
): readonly T[] {
  const [revision, judgeAgain] = useReducer((count: number) => count + 1, 0);
  const held = useMemo(() => {
    void revision;
    const nowMs = now();
    const holds = (item: T) => (deadlineOf(item) ?? Number.POSITIVE_INFINITY) > nowMs;
    return items.every(holds) ? items : items.filter(holds);
  }, [items, deadlineOf, now, revision]);
  useEffect(() => {
    void revision;
    return atNextDeadline(held.map(deadlineOf), now, judgeAgain);
  }, [held, deadlineOf, now, revision]);
  return held;
}
