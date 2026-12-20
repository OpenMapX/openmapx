"use client";

import { useEffect, useState } from "react";

/** Tracks `document.visibilityState === "visible"` so background tabs pause live polling. */
export function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(true);

  useEffect(() => {
    const onVisibility = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  return visible;
}

/**
 * Seeds `useRideStore` with the backend-configured default provider once the
 * catalog arrives and resets the selection on unmount so a stale provider does
 * not survive into the next trip.
 */
export function useRideProviderSync({
  providerId,
  defaultProvider,
  setProvider,
  reset,
}: {
  providerId: string | null;
  defaultProvider: string | null | undefined;
  setProvider: (id: string) => void;
  reset: () => void;
}) {
  useEffect(() => {
    if (!providerId && defaultProvider) setProvider(defaultProvider);
  }, [providerId, defaultProvider, setProvider]);

  useEffect(() => () => reset(), [reset]);
}

/** Refreshes ride quotes as soon as they expire while the panel is actively viewed. */
export function useAutoRefreshExpiredQuotes(
  expired: boolean,
  quotesEnabled: boolean,
  refetch: () => Promise<unknown>,
) {
  useEffect(() => {
    if (expired && quotesEnabled) void refetch();
  }, [expired, quotesEnabled, refetch]);
}
