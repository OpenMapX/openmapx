"use client";

import { useSyncExternalStore } from "react";
import { isInstalledShell } from "./mobile/mobileShellEnvironment";
import { KEEP_OFFLINE_APP_MESSAGE } from "./offlineApp";
import { createOfflinePackageStorage } from "./offlineAreas/packageStorage";
import type { OfflinePackageEntry } from "./offlineAreas/types";

/** Whether OpenMapX opens in this browser without a connection. "unneeded" without downloaded areas. */
export type OfflineAppState = "unneeded" | "saving" | "saved" | "failed";

/** Browsers end a longer task of a worker, which then never answers. */
const ANSWER_TIMEOUT_MS = 5 * 60 * 1000;

let state: OfflineAppState = "unneeded";
let requests = 0;
const listeners = new Set<() => void>();

function publish(next: OfflineAppState): void {
  state = next;
  for (const listener of listeners) listener();
}

function isUnreadable(area: OfflinePackageEntry): boolean {
  return area.status === "error" && area.lastError?.code === "STORAGE_UNAVAILABLE";
}

/**
 * Has the service worker keep a copy of the app for as long as this browser has
 * downloaded areas, so that their map opens without a connection. The phone app
 * opens its built-in map instead.
 */
export async function requestOfflineApp(language: string): Promise<void> {
  if (isInstalledShell() || !("serviceWorker" in navigator)) return;
  const request = ++requests;
  const areas = await createOfflinePackageStorage().list();
  if (request !== requests) return;
  const keep = areas.some(({ status }) => status === "ready");
  // An archive that cannot be read right now may still be there, so the copy stays as it is.
  if (!keep && areas.some(isUnreadable)) return;
  publish(keep ? "saving" : "unneeded");
  const { port1, port2 } = new MessageChannel();
  const finish = (kept: boolean) => {
    clearTimeout(timeout);
    port1.close();
    if (request === requests && keep) publish(kept ? "saved" : "failed");
  };
  const timeout = setTimeout(() => finish(false), ANSWER_TIMEOUT_MS);
  port1.onmessage = ({ data }: MessageEvent<{ kept: boolean }>) => finish(data.kept);
  const { active } = await navigator.serviceWorker.ready;
  active?.postMessage({ type: KEEP_OFFLINE_APP_MESSAGE, keep, language }, [port2]);
}

export function useOfflineAppState(): OfflineAppState {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => state,
    () => "unneeded",
  );
}
