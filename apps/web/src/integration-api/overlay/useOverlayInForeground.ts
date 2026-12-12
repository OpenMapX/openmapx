import { useSyncExternalStore } from "react";

function subscribe(onChange: () => void) {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}
const inactive = () => () => {};

/** For map-only polling and playback. Navigation and background work have separate lifetimes. */
export function useOverlayInForeground(active: boolean) {
  return useSyncExternalStore(
    active ? subscribe : inactive,
    () => active && document.visibilityState !== "hidden",
    () => false,
  );
}
