"use client";

import { useNavigationStore } from "@openmapx/core";
import { useRouteIncidents } from "@/lib/navigation/useRouteIncidents";
import { AlertWidget } from "./AlertWidget";

/**
 * The approach alert (speed camera, crossing, incident) the trip wants shown.
 * Subscribes to it alone, so its shrinking distance re-renders nothing else.
 * An incident goes at its deadline, also when no new position withdraws it.
 */
export function NavAlertSlot() {
  const alert = useNavigationStore((s) => s.activeAlert);
  const known = useNavigationStore((s) => s.routeIncidents);
  const held = useRouteIncidents();
  if (!alert) return null;
  const incident = known?.find(({ id }) => id === alert.id);
  return incident && !held.includes(incident) ? null : <AlertWidget alert={alert} />;
}
