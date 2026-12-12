"use client";

import Box from "@mui/material/Box";
import Skeleton from "@mui/material/Skeleton";
import Typography from "@mui/material/Typography";
import { useArrivals, useDepartures, useStopAlerts } from "@openmapx/core";
import { contributorsForRecords } from "@openmapx/mobility-core/contributors";
import type { Departure, MergedDeparture } from "@openmapx/mobility-core/transit";
import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import { SectionAttribution } from "@/components/ui/SectionAttribution";
import type { TransitClockLocation } from "@/lib/transitTime";
import { useNow } from "@/lib/useNow";
import { AlertsBanner } from "./AlertsBanner";
import { DepartureRow } from "./DepartureRow";
import { type BoardTab, TransitBoardHeader } from "./TransitBoardHeader";
import { TransitQueryNotice } from "./TransitDataStatus";

interface StopBoardViewProps {
  stopId: string;
  title: string;
  onBack: () => void;
  onDepartureClick: (departure: MergedDeparture) => void;
  /** Where the stop is: its times read in that place's local clock. */
  location?: TransitClockLocation | null;
}

function toMergedDeparture(departure: Departure): MergedDeparture {
  // Prefer the explicit provenance instance: opaque route ids (e.g. MOTIS
  // ms:ln references) carry a codec prefix, not the originating provider.
  const provider = departure.provenance?.instance ?? (departure.route.id.split(":")[0] || "entur");
  return {
    ...departure,
    providers: [provider],
  };
}

export function StopBoardView({
  stopId,
  title,
  onBack,
  onDepartureClick,
  location,
}: StopBoardViewProps) {
  const t = useTranslations("transit");
  const now = useNow(30_000);
  const [tab, setTab] = useState<BoardTab>("departures");
  const departuresQuery = useDepartures(stopId);
  const { data: departures, isLoading: departuresLoading } = departuresQuery;
  const arrivalsQuery = useArrivals(stopId);
  const { data: arrivals, isLoading: arrivalsLoading } = arrivalsQuery;
  const alertsQuery = useStopAlerts(stopId);
  const { data: alerts } = alertsQuery;

  const alertRouteIds = useMemo(
    () =>
      new Set(
        (alerts ?? [])
          .filter((alert) => alert.severity === "severe" || alert.severity === "critical")
          .flatMap((alert) => alert.affectedRouteIds),
      ),
    [alerts],
  );

  const activeQuery = tab === "departures" ? departuresQuery : arrivalsQuery;
  const uncertain = activeQuery.isError || activeQuery.freshness?.isPartial;
  const items = tab === "departures" ? departures : arrivals;
  const isLoading = tab === "departures" ? departuresLoading : arrivalsLoading;
  const hasArrivals = Boolean(arrivals?.length);
  const mergedAttributions = contributorsForRecords([...(items ?? []), ...(alerts ?? [])]);

  return (
    <Box
      sx={{
        display: "flex",
        flexDirection: "column",
        height: { xs: "auto", sm: "100dvh" },
      }}
    >
      <TransitBoardHeader
        title={title}
        caption={t(tab)}
        tab={tab}
        onTab={setTab}
        hasArrivals={hasArrivals}
        onBack={onBack}
      />
      <Box sx={{ flex: 1, overflowY: { xs: "visible", sm: "auto" } }}>
        {alerts && alerts.length > 0 && (
          <Box sx={{ px: 1.5, pt: 1, pb: 0.5 }}>
            <AlertsBanner alerts={alerts} />
          </Box>
        )}
        <TransitQueryNotice
          failed={activeQuery.isError}
          partial={activeQuery.freshness?.isPartial}
          onRetry={() => {
            void activeQuery.refetch();
          }}
          retrying={activeQuery.isFetching}
        />
        {isLoading && !items ? (
          <Box>
            {[1, 2, 3, 4, 5].map((index) => (
              <Box
                key={index}
                sx={{ display: "flex", alignItems: "center", gap: 1, px: 1.5, py: 1.25 }}
              >
                <Box sx={{ flex: 1 }}>
                  <Skeleton variant="text" width="60%" height={16} />
                  <Skeleton variant="rounded" width={36} height={20} sx={{ mt: 0.5 }} />
                </Box>
                <Skeleton variant="text" width={40} height={16} />
              </Box>
            ))}
          </Box>
        ) : items && items.length > 0 ? (
          <Box>
            {items.map((departure) => (
              <Box key={`${departure.tripId}-${departure.scheduledAt}-${departure.route.id}`}>
                <DepartureRow
                  departure={departure}
                  showPlatform
                  now={now}
                  freshness={activeQuery.freshness}
                  queryFailed={activeQuery.isError}
                  onClick={(item) => onDepartureClick(toMergedDeparture(item))}
                  hasAlert={alertRouteIds.has(departure.route.id)}
                  location={location}
                />
              </Box>
            ))}
          </Box>
        ) : !uncertain && !isLoading ? (
          <Box sx={{ px: 2, py: 3, textAlign: "center" }}>
            <Typography
              variant="body2"
              sx={{
                color: "text.secondary",
              }}
            >
              {t("noDeparturesGeneric", { tab: t(tab) })}
            </Typography>
          </Box>
        ) : null}
        {/* Credits follow the list, where they don't push departures down. */}
        <SectionAttribution attributions={mergedAttributions} inset />
      </Box>
    </Box>
  );
}
