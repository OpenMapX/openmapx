import { useCallback, useEffect, useRef } from "react";

/**
 * Returns what begins a new attempt to start a trip. Its signal is aborted when
 * `offered` ends or the component goes, because the trip is not wanted any more.
 */
export function useStartSignal(offered: boolean): () => AbortSignal {
  const attempt = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!offered) return;
    return () => attempt.current?.abort();
  }, [offered]);
  return useCallback(() => {
    attempt.current = new AbortController();
    return attempt.current.signal;
  }, []);
}
