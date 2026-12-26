"use client";

import { useNavigationStore } from "@openmapx/core";
import { AlertWidget } from "./AlertWidget";

/**
 * The approach alert (speed camera, crossing, incident) the trip wants shown.
 * Subscribes to it alone, so its shrinking distance re-renders nothing else.
 */
export function NavAlertSlot() {
  const alert = useNavigationStore((s) => s.activeAlert);
  return alert ? <AlertWidget alert={alert} /> : null;
}
