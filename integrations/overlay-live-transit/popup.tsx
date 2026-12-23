"use client";

import {
  contributorsForRecordFields,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import type { LiveTransitVehicle } from "@openmapx/mobility-core/transit";
import { useTranslations } from "next-intl";
import { AttributionStrip } from "@/integration-api/components/AttributionStrip";
import { useDateTimeFormat } from "@/integration-api/runtime/useDateTimeFormat";
import type { LiveTransitSnapshot } from "./types";

export interface ParsedVehicle extends LiveTransitVehicle {
  speedKmh: number | null;
  color: string;
  alerts: LiveTransitSnapshot["alerts"];
}

const severityColor = {
  critical: "#B91C1C",
  severe: "#DC2626",
  warning: "#D97706",
  info: "#2563EB",
};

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
    <div style={{ minWidth: 210 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            background: vehicle.color,
            color: "#fff",
            fontWeight: 700,
            fontSize: 14,
            borderRadius: 6,
            minWidth: 48,
            height: 32,
            padding: "0 10px",
          }}
        >
          {vehicle.displayLabel}
        </span>
      </div>
      {vehicle.secondaryLabel && (
        <div style={{ fontSize: 12, color: "var(--omx-overlay-text-secondary)" }}>
          {vehicle.secondaryLabel}
        </div>
      )}
      {vehicle.codespaceId && (
        <div style={{ fontSize: 12, color: "var(--omx-overlay-text-secondary)" }}>
          {t("codespace", { id: vehicle.codespaceId })}
        </div>
      )}
      {vehicle.speedKmh != null && vehicle.speedKmh > 0 && (
        <div style={{ fontSize: 12, color: "var(--omx-overlay-text-secondary)" }}>
          {vehicle.speedKmh} km/h
        </div>
      )}
      <div style={{ fontSize: 11, color: "var(--omx-overlay-text-secondary)" }}>
        {t("lastUpdated", {
          time: dates.time(vehicle.updatedAt),
        })}
      </div>
      {vehicle.positionKind === "interpolated" && (
        <div
          style={{ fontSize: 11, color: "var(--omx-overlay-text-secondary)", fontStyle: "italic" }}
        >
          {t("estimatedPosition")}
        </div>
      )}
      {alerts.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 4, marginTop: 10 }}>
          {alerts.map((alert) => (
            <div
              key={alert.id}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                fontSize: 12,
              }}
            >
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  background: severityColor[alert.severity],
                  color: "#fff",
                  fontWeight: 700,
                  fontSize: 10,
                  borderRadius: 999,
                  minWidth: 20,
                  height: 20,
                  padding: "0 6px",
                }}
              >
                {t(`severity.${alert.severity}`)}
              </span>
              <span>{alert.title}</span>
            </div>
          ))}
        </div>
      )}
      <div
        style={{
          fontSize: 11,
          color: "var(--omx-overlay-text-secondary)",
          borderTop: "1px solid #e5e7eb",
          paddingTop: 6,
          marginTop: 8,
        }}
      >
        <AttributionStrip attributions={attributions} provenanceDisplay="details" />
      </div>
    </div>
  );
}
