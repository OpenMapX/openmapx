"use client";

import Box from "@mui/material/Box";
import Skeleton from "@mui/material/Skeleton";
import Typography from "@mui/material/Typography";
import type { Place } from "@openmapx/core";
import {
  useLinkedTransitAlerts,
  useLinkedTransitArrivals,
  useLinkedTransitDepartures,
} from "@openmapx/core";
import { contributorsForRecords } from "@openmapx/mobility-core/contributors";
import type { MergedDeparture, TransportMode } from "@openmapx/mobility-core/transit";
import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import { SectionAttribution } from "@/components/ui/SectionAttribution";
import { useNow } from "@/lib/useNow";
import { DepartureRow } from "./DepartureRow";
import { type BoardTab, TransitBoardHeader } from "./TransitBoardHeader";
import { TransitQueryNotice } from "./TransitDataStatus";

const MODE_LABEL_KEYS: Partial<Record<TransportMode, string>> = {
  rail: "trains",
  subway: "subway",
  tram: "trams",
  bus: "buses",
  ferry: "ferries",
  gondola: "gondola",
  funicular: "funicular",
  cable_car: "cableCar",
  monorail: "monorail",
  other: "otherModes",
};

interface PlaceDeparturesViewProps {
  place: Place;
  onBack: () => void;
  modeFilter?: TransportMode | null;
  onDepartureClick: (dep: MergedDeparture) => void;
}

export function PlaceDeparturesView({
  place,
  onBack,
  modeFilter,
  onDepartureClick,
}: PlaceDeparturesViewProps) {
  const t = useTranslations("transit");
  const now = useNow(30_000);
  const departuresQuery = useLinkedTransitDepartures(place);
  const { data: departures, isLoading: depsLoading } = departuresQuery;
  const [tab, setTab] = useState<BoardTab>("departures");
  const arrivalsQuery = useLinkedTransitArrivals(place);
  const { data: arrivals, isLoading: arrivalsLoading } = arrivalsQuery;

  const alertsQuery = useLinkedTransitAlerts(place);
  const { data: alerts } = alertsQuery;

  const alertRouteIds = useMemo(
    () =>
      new Set(
        (alerts ?? [])
          .filter((a) => a.severity === "severe" || a.severity === "critical")
          .flatMap((a) => a.affectedRouteIds),
      ),
    [alerts],
  );

  const activeQuery = tab === "departures" ? departuresQuery : arrivalsQuery;
  const uncertain = activeQuery.isError || activeQuery.freshness?.isPartial;
  const items = tab === "departures" ? departures : arrivals;
  const isLoading = tab === "departures" ? depsLoading : arrivalsLoading;
  const filtered = modeFilter ? items?.filter((d) => d.route.mode === modeFilter) : items;
  const modeLabel = (mode: TransportMode) => {
    const key = MODE_LABEL_KEYS[mode];
    return key ? t(key) : mode;
  };
  const hasArrivals = Boolean(arrivals?.length);
  const displayedAlertIds = new Set((filtered ?? []).map((row) => row.route.id));
  const mergedAttributions = contributorsForRecords([
    ...(filtered ?? []),
    ...(alerts ?? []).filter(
      (alert) =>
        (alert.severity === "severe" || alert.severity === "critical") &&
        alert.affectedRouteIds.some((id) => displayedAlertIds.has(id)),
    ),
  ]);

  return (
    <Box
      sx={{
        display: "flex",
        flexDirection: "column",
        // On desktop: match panel height so only the list area scrolls (not the Paper)
        height: { xs: "auto", sm: "100dvh" },
      }}
    >
      <TransitBoardHeader
        title={place.name}
        caption={modeFilter ? `${modeLabel(modeFilter)} ${t(tab)}` : t(tab)}
        tab={tab}
        onTab={setTab}
        hasArrivals={hasArrivals}
        onBack={onBack}
      />
      <Box sx={{ flex: 1, overflowY: { xs: "visible", sm: "auto" } }}>
        <TransitQueryNotice
          failed={activeQuery.isError}
          partial={activeQuery.freshness?.isPartial}
          onRetry={() => {
            void activeQuery.refetch();
          }}
          retrying={activeQuery.isFetching}
        />
        {isLoading && !items ? (
          /* Loading skeletons */
          <Box>
            {[1, 2, 3, 4, 5].map((i) => (
              <Box
                key={i}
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
        ) : filtered && filtered.length > 0 ? (
          /* Transit list */
          <Box>
            {filtered.map((dep) => (
              <Box key={`${dep.tripId}-${dep.scheduledAt}`}>
                <DepartureRow
                  departure={dep}
                  showPlatform
                  now={now}
                  freshness={activeQuery.freshness}
                  queryFailed={activeQuery.isError}
                  onClick={(dep) => onDepartureClick(dep as MergedDeparture)}
                  hasAlert={alertRouteIds.has(dep.route.id)}
                  location={{ lat: place.coordinates[1], lng: place.coordinates[0] }}
                />
              </Box>
            ))}
          </Box>
        ) : !uncertain && !isLoading ? (
          /* Empty state */
          <Box sx={{ px: 2, py: 3, textAlign: "center" }}>
            <Typography
              variant="body2"
              sx={{
                color: "text.secondary",
              }}
            >
              {modeFilter
                ? t("noDeparturesMode", { mode: modeLabel(modeFilter), tab: t(tab) })
                : t("noDeparturesGeneric", { tab: t(tab) })}
            </Typography>
          </Box>
        ) : null}
        {/* Credits follow the list, where they don't push departures down. */}
        <SectionAttribution attributions={mergedAttributions} inset />
      </Box>
    </Box>
  );
}
