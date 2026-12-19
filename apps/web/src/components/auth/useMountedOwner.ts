"use client";

import { useEffect, useRef } from "react";

/**
 * Returns a capture helper that produces a predicate staying `true` only while
 * this component remains mounted for the same `owner` (including across
 * unmount/remount or A→B→A owner transitions).
 */
export function useMountedOwner<T>(owner: T): () => () => boolean {
  const activeTokenRef = useRef<{ owner: T } | null>(null);

  useEffect(() => {
    const token = { owner };
    activeTokenRef.current = token;
    return () => {
      if (activeTokenRef.current === token) {
        activeTokenRef.current = null;
      }
    };
  }, [owner]);

  return () => {
    const captured = activeTokenRef.current;
    return () =>
      captured !== null && activeTokenRef.current === captured && captured.owner === owner;
  };
}
