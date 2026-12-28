"use client";

import type { NavigationConnectivity } from "@openmapx/core";
import { isApiRequestAbortedError, useNavigationStore } from "@openmapx/core";
import { useEffect } from "react";

export function readNavigationConnectivity(): NavigationConnectivity {
  return typeof navigator !== "undefined" && navigator.onLine === false ? "offline" : "online";
}

/** Network failures are intentionally narrow: HTTP errors are server failures, not connectivity. */
export function isConnectivityFailure(
  error: unknown,
  connectivity: NavigationConnectivity,
): boolean {
  if (connectivity === "offline") return true;
  if (error instanceof TypeError) return true;
  if (!error || typeof error !== "object") return false;
  const value = error as { name?: unknown; message?: unknown };
  if (value.name === "NetworkError" || value.name === "OfflineError") return true;
  return (
    typeof value.message === "string" && /network|failed to fetch|offline/i.test(value.message)
  );
}

/** Whether a request got no answer from the server at all, which includes one that ran out of time. */
export function isUnanswered(error: unknown): boolean {
  return (
    isConnectivityFailure(error, "online") ||
    (isApiRequestAbortedError(error) && error.code === "timeout")
  );
}

/**
 * Keeps the store's connectivity in line with the browser while no trip is
 * shown. A trip reports its own: a brief loss of the connection is no change to it.
 */
export function useNavigationConnectivity(): void {
  const tripShown = useNavigationStore((state) => state.tripSessionId !== null);
  const setConnectivity = useNavigationStore((state) => state.setConnectivity);

  useEffect(() => {
    if (tripShown) return;
    const sync = () => setConnectivity(readNavigationConnectivity());
    sync();
    window.addEventListener("online", sync);
    window.addEventListener("offline", sync);
    return () => {
      window.removeEventListener("online", sync);
      window.removeEventListener("offline", sync);
    };
  }, [tripShown, setConnectivity]);
}
