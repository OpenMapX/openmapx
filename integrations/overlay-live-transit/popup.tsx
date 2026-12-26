"use client";

import { useVehicleJourney } from "@openmapx/core";
import {
  contributorsForRecordFields,
  contributorsForRecords,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import type { LiveTransitVehicle, VehicleJourneyStop } from "@openmapx/mobility-core/transit";
import { useTranslations } from "next-intl";
import { AttributionStrip } from "@/integration-api/components/AttributionStrip";
import { PopupCard } from "@/integration-api/components/PopupCard";
import {
  stopTransitTime,
  transitClockText,
  transitDelayMinutes,
} from "@/integration-api/runtime/transitTime";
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

const NEXT_STOPS = 3;

/** The stops after a moment, with the time the vehicle is expected at each. */
function stopsAfter(stops: readonly VehicleJourneyStop[], moment: number) {
  return stops.flatMap((stop) => {
    const arrival = stopTransitTime(stop, "arrival");
    const time = arrival.scheduledAt || arrival.expectedAt ? arrival : stopTransitTime(stop);
    const at = time.expectedAt ?? time.scheduledAt;
    if (!at || Date.parse(at) < moment) return [];
    return [{ stop, at, delay: transitDelayMinutes(time) ?? 0 }];
  });
}

/** A mounted popup owns only the vehicle fields, stops and two alert summaries it displays. */
export function LiveTransitPopup({ vehicle }: { vehicle: ParsedVehicle }) {
  const t = useTranslations("liveTransit");
  const dates = useDateTimeFormat();
  const journeyQuery = useVehicleJourney(vehicle.tripId ?? null);
  const stops = (journeyQuery.data?.stops ?? []).filter((stop) => !stop.canceled);
  const destination = stops.at(-1);
  // The stops ahead of the position the map shows, which may be a minute old.
  const nextStops = stopsAfter(stops, Date.parse(vehicle.updatedAt)).slice(0, NEXT_STOPS);
  const delay = nextStops[0]?.delay ?? 0;
  const observed = vehicle.positionKind === "observed";
  const alerts = vehicle.alerts.slice(0, 2);
  const attributions = snapshotContributors(
    contributorsForRecordFields(vehicle, [
      "displayLabel",
      "mode",
      observed ? "updatedAt" : "positionKind",
      ...(vehicle.secondaryLabel && !destination ? ["secondaryLabel"] : []),
      ...(vehicle.codespaceId ? ["codespaceId"] : []),
      ...(vehicle.speedKmh != null && vehicle.speedKmh > 0 ? ["speed"] : []),
    ]),
    contributorsForRecords(destination ? [destination, ...nextStops.map(({ stop }) => stop)] : []),
    ...alerts.map((alert) => contributorsForRecordFields(alert, ["title", "severity"])),
  );
  return (
    <PopupCard
      title={destination?.name ?? vehicle.secondaryLabel ?? ""}
      figure={{ text: vehicle.displayLabel, color: vehicle.color }}
      subtitle={vehicle.codespaceId ? t("codespace", { id: vehicle.codespaceId }) : ""}
      facts={[
        vehicle.speedKmh != null && vehicle.speedKmh > 0 ? `${vehicle.speedKmh} km/h` : "",
        observed ? t("lastUpdated", { time: dates.time(vehicle.updatedAt) }) : "",
      ]}
      rows={nextStops.map(({ stop, at }) => ({
        label: stop.name,
        value: transitClockText(dates.time, at, stop),
      }))}
      notes={[
        journeyQuery.isError && !destination ? t("stopsUnavailable") : "",
        observed ? "" : t("estimatedPosition"),
      ]}
      tags={[
        { text: delay > 0 ? t("late", { minutes: delay }) : "", tone: "error" },
        ...alerts.map((alert) => ({
          text: `${t(`severity.${alert.severity}`)}: ${alert.title}`,
          tone: severityTone[alert.severity],
        })),
      ]}
    >
      <AttributionStrip attributions={attributions} provenanceDisplay="details" />
    </PopupCard>
  );
}
