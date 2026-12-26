import { useCallback, useEffect, useRef } from "react";

/** The page can start one trip, whichever of the offered ones it is. */
let latest: AbortController | null = null;

/**
 * Returns what begins a new attempt to start a trip, which gives up any earlier
 * one. Its signal is also aborted when `offered` ends or the component goes,
 * because the trip is not wanted any more.
 */
export function useStartSignal(offered: boolean): () => AbortSignal {
  const own = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!offered) return;
    return () => own.current?.abort();
  }, [offered]);
  return useCallback(() => {
    latest?.abort();
    latest = own.current = new AbortController();
    return latest.signal;
  }, []);
}
