"use client";

import { useEffect, useState } from "react";
import { useInterval } from "@/hooks/useTimers";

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
