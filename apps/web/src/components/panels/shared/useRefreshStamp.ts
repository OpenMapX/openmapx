"use client";

import { useEffect, useState } from "react";
import { useInterval } from "@/hooks/useTimers";
import { repeatInForeground } from "@/integration-api/overlay/repeatInForeground";
import { useOverlayInForeground } from "@/integration-api/overlay/useOverlayInForeground";

/** The shortest pause between two requests of one still, whatever the source says. */
const MIN_REFRESH_SEC = 30;

function pageShown(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

/**
 * When the still should be re-requested: a new stamp every `refreshSec`
 * seconds (at least 30), counted only while the element is on screen and the
 * page is shown. A hidden section or tab asks for nothing. The element is
 * taken through the returned callback ref, so a frame that mounts after the
 * first render (a new still after a failed one) is observed too.
 */
export function useRefreshStamp(
  refreshSec: number | undefined,
): [
  (element: HTMLElement | null) => void,
  number | undefined,
  (stamp: number | undefined) => void,
] {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [stamp, setStamp] = useState<number | undefined>(undefined);
  const [onScreen, setOnScreen] = useState(false);
  const [shown, setShown] = useState(pageShown);
  const refreshing = refreshSec !== undefined && refreshSec > 0;

  useEffect(() => {
    if (!refreshing || !element || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      const last = entries.at(-1);
      if (last) setOnScreen(last.isIntersecting);
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      // A frame that is gone is not on screen; the next one reports for itself.
      setOnScreen(false);
    };
  }, [element, refreshing]);

  useEffect(() => {
    if (!refreshing) return;
    const onChange = () => setShown(pageShown());
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, [refreshing]);

  useInterval(
    () => setStamp(Date.now()),
    refreshing && onScreen && shown ? Math.max(refreshSec, MIN_REFRESH_SEC) * 1000 : null,
  );

  return [setElement, stamp, setStamp];
}

// A still can refresh every ten minutes or never. Check display independently,
// without asking the publisher to send a new image. A failed check ends the card.
export function useCameraStill(proxy: string) {
  const [unavailable, setUnavailable] = useState(false);
  const visible = useOverlayInForeground(!unavailable);
  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    const stop = repeatInForeground(async () => {
      try {
        const response = await fetch(proxy, {
          method: "HEAD",
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]),
        });
        if (response.status === 204) return;
      } catch {
        // Loss of contact also ends permission to keep showing the still.
      }
      if (!controller.signal.aborted) setUnavailable(true);
    }, 30_000);
    return () => {
      stop();
      controller.abort();
    };
  }, [proxy, visible]);
  return { visible, withdraw: () => setUnavailable(true) };
}
