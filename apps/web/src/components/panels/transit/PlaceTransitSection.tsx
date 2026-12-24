"use client";

import ChevronRightIcon from "@mui/icons-material/ChevronRight";
import DirectionsTransitIcon from "@mui/icons-material/DirectionsTransit";
import ScheduleIcon from "@mui/icons-material/Schedule";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import ButtonBase from "@mui/material/ButtonBase";
import Divider from "@mui/material/Divider";
import Skeleton from "@mui/material/Skeleton";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import type { Place } from "@openmapx/core";
import {
  useLinkedTransitAlerts,
  useLinkedTransitDepartures,
  useLinkedTransitFacilities,
  useLinkedTransitRoutes,
} from "@openmapx/core";
import { contributorsForRecords } from "@openmapx/mobility-core/contributors";
import type { MergedDeparture, MergedRoute, TransportMode } from "@openmapx/mobility-core/transit";
import { useTranslations } from "next-intl";
import type { KeyboardEvent } from "react";
import { useMemo } from "react";
import { AttributionStrip } from "@/components/ui/AttributionStrip";
import { BRAND, RADIUS } from "@/integration-api/runtime/theme";
import { useNow } from "@/lib/useNow";
import { PanelSectionTitle } from "../shared/PanelSectionTitle";
import { boardAlertSeverities } from "./AlertCard";
import { AlertsBanner } from "./AlertsBanner";
import { DepartureRow } from "./DepartureRow";
import { FacilitiesSection } from "./FacilitiesSection";
import { RouteBadge } from "./RouteBadge";
import { TransitQueryNotice } from "./TransitDataStatus";
import { transportMode } from "./transportMode";

const MAX_BADGES_PER_MODE = 8;

function groupByMode(routes: MergedRoute[]): Map<TransportMode, MergedRoute[]> {
  const map = new Map<TransportMode, MergedRoute[]>();
  for (const route of routes) {
    const group = map.get(route.mode) ?? [];
    group.push(route);
    map.set(route.mode, group);
  }
  return map;
}

interface PlaceTransitSectionProps {
  place: Place;
  onOpenDepartures: (mode?: TransportMode) => void;
  onOpenLineDetail?: (route: MergedRoute) => void;
  onOpenTripDetail?: (dep: MergedDeparture) => void;
}

export function PlaceTransitSection({
  place,
  onOpenDepartures,
  onOpenLineDetail,
  onOpenTripDetail,
}: PlaceTransitSectionProps) {
  const t = useTranslations("transit");
  const tc = useTranslations("common");
  const now = useNow(30_000);
  const routesQuery = useLinkedTransitRoutes(place);
  const { data: routes, isLoading } = routesQuery;
  const alertsQuery = useLinkedTransitAlerts(place);
  const { data: alerts } = alertsQuery;
  const departuresQuery = useLinkedTransitDepartures(place);
  const { data: departures, isLoading: depsLoading } = departuresQuery;
  const facilitiesQuery = useLinkedTransitFacilities(place);
  const { data: facilities } = facilitiesQuery;
  // Hidden route counts are displayed data; the timetable preview shows only five rows.
  const mergedAttributions = contributorsForRecords([
    ...(routes ?? []),
    ...(alerts ?? []),
    ...(departures ?? []).slice(0, 5),
    ...(facilities ?? []),
  ]);

  const alertSeverities = useMemo(() => boardAlertSeverities(alerts), [alerts]);

  // Show skeleton while loading only if we haven't confirmed there are no routes
  const hasDepartures = Boolean(departures?.length);
  const uncertainDepartures = departuresQuery.isError || departuresQuery.freshness?.isPartial;
  if (isLoading && !routes && !hasDepartures && !uncertainDepartures) {
    return (
      <Box sx={{ px: 2, py: 1 }}>
        <Divider sx={{ mb: 1.5 }} />
        <Skeleton variant="text" width="40%" height={16} sx={{ mb: 1 }} />
        <Box sx={{ display: "flex", gap: 0.75, flexWrap: "wrap" }}>
          {[1, 2, 3].map((i) => (
            <Skeleton key={i} variant="rounded" width={36} height={24} />
          ))}
        </Box>
      </Box>
    );
  }

  // No transit data for this place — render nothing
  if (!routes?.length && !hasDepartures && !uncertainDepartures) return null;

  const grouped = groupByMode(routes ?? []);

  return (
    <Box sx={{ px: 2, py: 1 }}>
      <Divider sx={{ mb: 1.5 }} />
      <PanelSectionTitle icon={<DirectionsTransitIcon />}>{t("transit")}</PanelSectionTitle>
      {alerts && alerts.length > 0 && (
        <Box sx={{ mb: 1.25 }}>
          <AlertsBanner alerts={alerts} />
        </Box>
      )}
      {/* Routes grouped by mode */}
      {Array.from(grouped.entries()).map(([mode, modeRoutes]) => {
        const { Icon, labelKey } = transportMode(mode);
        const label = t(labelKey);
        return (
          <Box key={mode} sx={{ mb: 1.25 }}>
            <ButtonBase
              aria-label={t("viewDepartures", { mode: label })}
              onClick={() => onOpenDepartures(mode)}
              sx={{
                display: "flex",
                alignItems: "center",
                justifyContent: "flex-start",
                gap: 0.5,
                mb: 0.75,
                width: "calc(100% + 8px)",
                mx: -0.5,
                px: 0.5,
                py: "2px",
                borderRadius: RADIUS.field,
                "&:hover": { bgcolor: "action.hover" },
              }}
            >
              <Icon fontSize="inline" sx={{ color: "text.secondary" }} />
              <Typography
                variant="caption"
                sx={{
                  color: "text.secondary",
                  fontWeight: 500,
                  flex: 1,
                  textAlign: "left",
                }}
              >
                {label}
              </Typography>
              <ChevronRightIcon fontSize="inline" sx={{ color: "text.disabled" }} />
            </ButtonBase>
            <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.5, alignItems: "center" }}>
              {modeRoutes.slice(0, MAX_BADGES_PER_MODE).map((route) => {
                const tooltipTitle = (route.providerNames ?? route.providers).join(" · ");
                return (
                  <Tooltip key={route.id} title={tooltipTitle} placement="top" arrow>
                    <span>
                      <RouteBadge
                        shortName={route.shortName}
                        color={route.color}
                        textColor={route.textColor}
                        mode={route.mode}
                        onClick={onOpenLineDetail ? () => onOpenLineDetail(route) : undefined}
                      />
                    </span>
                  </Tooltip>
                );
              })}
              {modeRoutes.length > MAX_BADGES_PER_MODE && (
                <Typography
                  component="span"
                  role="button"
                  tabIndex={0}
                  variant="caption"
                  onClick={() => onOpenDepartures(mode)}
                  onKeyDown={(e: KeyboardEvent) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onOpenDepartures(mode);
                    }
                  }}
                  sx={{
                    color: BRAND,
                    cursor: "pointer",
                    "&:hover": { textDecoration: "underline" },
                  }}
                >
                  {t("moreRoutes", { count: modeRoutes.length - MAX_BADGES_PER_MODE })}
                </Typography>
              )}
            </Box>
          </Box>
        );
      })}
      {/* Departures preview */}
      <Box sx={{ display: "flex", alignItems: "center", gap: 0.75, mt: 1.25, mb: 0.5 }}>
        <ScheduleIcon fontSize="inline" sx={{ color: "text.secondary" }} />
        <Typography
          variant="caption"
          sx={{
            color: "text.secondary",
            fontWeight: 500,
          }}
        >
          {t("nextDepartures")}
        </Typography>
      </Box>
      <TransitQueryNotice
        failed={departuresQuery.isError}
        partial={departuresQuery.freshness?.isPartial}
        onRetry={() => {
          void departuresQuery.refetch();
        }}
        retrying={departuresQuery.isFetching}
      />
      {depsLoading && !departures && (
        <Box sx={{ mt: 1 }}>
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} height={48} />
          ))}
        </Box>
      )}
      {departures && departures.length > 0 ? (
        <Box sx={{ mt: 0.5, mb: 0.5 }}>
          {departures.slice(0, 5).map((dep) => (
            <DepartureRow
              key={`${dep.tripId}-${dep.scheduledAt}-${dep.route.id}`}
              departure={dep}
              now={now}
              freshness={departuresQuery.freshness}
              queryFailed={departuresQuery.isError}
              onClick={
                onOpenTripDetail ? (dep) => onOpenTripDetail(dep as MergedDeparture) : undefined
              }
              alertSeverity={alertSeverities.get(dep.route.id)}
              location={{ lat: place.coordinates[1], lng: place.coordinates[0] }}
            />
          ))}
        </Box>
      ) : !depsLoading &&
        departures &&
        !departuresQuery.isError &&
        !departuresQuery.freshness?.isPartial ? (
        <Typography
          variant="caption"
          sx={{
            color: "text.secondary",
            mt: 0.5,
            display: "block",
          }}
        >
          {t("noDeparturesInNext60")}
        </Typography>
      ) : null}
      {/* Facilities */}
      {facilities && facilities.length > 0 && (
        <>
          <Divider sx={{ my: 1 }} />
          <Box sx={{ mx: -2 }}>
            <FacilitiesSection facilities={facilities} />
          </Box>
        </>
      )}
      {/* Open departures button */}
      <Button
        variant="outlined"
        size="small"
        startIcon={<ScheduleIcon />}
        onClick={() => onOpenDepartures()}
        sx={{ mt: 1 }}
      >
        {t("viewDeparturesArrivals")}
      </Button>
      <AttributionStrip
        attributions={mergedAttributions}
        variant="inline"
        label={tc("dataSources")}
      />
    </Box>
  );
}
