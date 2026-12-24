"use client";

import {
  contributorsForRecordFields,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import type { LiveTransitVehicle } from "@openmapx/mobility-core/transit";
import { useTranslations } from "next-intl";
import { AttributionStrip } from "@/integration-api/components/AttributionStrip";
import { PopupCard } from "@/integration-api/components/PopupCard";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import type { LiveTransitSnapshot } from "./types";

export interface ParsedVehicle extends LiveTransitVehicle {
  speedKmh: number | null;
  color: string;
  alerts: LiveTransitSnapshot["alerts"];
}

const severityTone = {
  critical: "critical",
  severe: "major",
  warning: "warning",
  info: "info",
} as const;

/** A mounted popup owns only the vehicle fields and two alert summaries it displays. */
export function LiveTransitPopup({ vehicle }: { vehicle: ParsedVehicle }) {
  const t = useTranslations("liveTransit");
  const dates = useDateTimeFormat();
  const alerts = vehicle.alerts.slice(0, 2);
  const attributions = snapshotContributors(
    contributorsForRecordFields(vehicle, [
      "displayLabel",
      "updatedAt",
      "mode",
      ...(vehicle.positionKind === "interpolated" ? ["positionKind"] : []),
      ...(vehicle.secondaryLabel ? ["secondaryLabel"] : []),
      ...(vehicle.codespaceId ? ["codespaceId"] : []),
      ...(vehicle.speedKmh != null && vehicle.speedKmh > 0 ? ["speed"] : []),
    ]),
    ...alerts.map((alert) => contributorsForRecordFields(alert, ["title", "severity"])),
  );
  return (
    <PopupCard
      title={vehicle.secondaryLabel ?? ""}
      figure={{ text: vehicle.displayLabel, color: vehicle.color }}
      subtitle={vehicle.codespaceId ? t("codespace", { id: vehicle.codespaceId }) : ""}
      facts={[
        vehicle.speedKmh != null && vehicle.speedKmh > 0 ? `${vehicle.speedKmh} km/h` : "",
        t("lastUpdated", { time: dates.time(vehicle.updatedAt) }),
      ]}
      notes={[vehicle.positionKind === "interpolated" ? t("estimatedPosition") : ""]}
      tags={alerts.map((alert) => ({
        text: `${t(`severity.${alert.severity}`)}: ${alert.title}`,
        tone: severityTone[alert.severity],
      }))}
    >
      <AttributionStrip attributions={attributions} provenanceDisplay="details" />
    </PopupCard>
  );
}
