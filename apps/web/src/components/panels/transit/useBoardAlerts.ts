import type { AlertSeverity, ServiceAlert } from "@openmapx/mobility-core/transit";
import { inStopAlertWindow } from "@openmapx/mobility-core/transit-alerts";
import { useMemo } from "react";

/** Recheck cached alerts on the same clock that updates the departures. */
export function useBoardAlerts(data: readonly ServiceAlert[] | undefined, now: number) {
  return useMemo(() => {
    const alerts = data?.filter((alert) => inStopAlertWindow(alert, now)) ?? [];
    // Board rows flag only the strongest severe or critical alert for a line.
    const alertSeverities = new Map<string, AlertSeverity>();
    for (const { severity, affectedRouteIds } of alerts) {
      if (severity !== "severe" && severity !== "critical") continue;
      for (const id of affectedRouteIds) {
        if (alertSeverities.get(id) !== "critical") alertSeverities.set(id, severity);
      }
    }
    return { alerts, alertSeverities };
  }, [data, now]);
}
