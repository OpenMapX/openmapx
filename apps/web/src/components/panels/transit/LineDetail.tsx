"use client";

import Box from "@mui/material/Box";
import Skeleton from "@mui/material/Skeleton";
import Typography from "@mui/material/Typography";
import type { Place } from "@openmapx/core";
import {
  routeColor,
  useLinkedTransitStops,
  useRouteAlerts,
  useRouteStops,
  useTransitRoute,
} from "@openmapx/core";
import {
  contributorsForField,
  contributorsForRecords,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import type { MergedRoute, TransitRoute, TransitStop } from "@openmapx/mobility-core/transit";
import { useTranslations } from "next-intl";
import { useMemo } from "react";
import { AttributionStrip } from "@/components/ui/AttributionStrip";
import { ClickableRow } from "@/components/ui/ClickableRow";
import { ResultNotice } from "@/components/ui/ResultNotice";
import { PRIMARY_BLUE, RADIUS } from "@/integration-api/runtime/theme";
import { PanelDetailHeader } from "../shared/PanelDetailHeader";
import { AlertsBanner } from "./AlertsBanner";
import { RouteBadge } from "./RouteBadge";

interface LineDetailProps {
  routeId: string;
  /** Already-fetched route data — used immediately for the header without a loading flash. */
  routeHint?: MergedRoute;
  /** Place the user came from — used to derive a hint stop for the stop sequence query. */
  place?: Place;
  /** When omitted, no stop is highlighted and stop clicks are no-ops. */
  currentStop?: TransitStop;
  onBack: () => void;
  /** Requires `currentStop` to be provided — no-op without it. */
  onSelectStop?: (stop: TransitStop) => void;
}

export function LineDetail({
  routeId,
  routeHint,
  place,
  currentStop,
  onBack,
  onSelectStop,
}: LineDetailProps) {
  const t = useTranslations("transit");
  const tc = useTranslations("common");
  const routeQuery = useTransitRoute(routeId);
  const { data: routeData, isLoading: routeLoading } = routeQuery;
  // Fall back to the already-fetched hint so the header is never empty.
  // routeData is TransitRoute (no providers), routeHint is MergedRoute (has providers).
  const route: (TransitRoute & { providers?: string[] }) | null = routeData ?? routeHint ?? null;
  const providersList = routeHint?.providers ?? (route as MergedRoute)?.providers ?? [];

  // Derive a hint stop for providers without a route-stops endpoint.
  // Prefer route-specific hint from backend, otherwise pick a stop from the
  // same provider as the route.
  const linkedStopsQuery = useLinkedTransitStops(place ?? null);
  const { data: linkedStops } = linkedStopsQuery;
  const hintStopId = useMemo(() => {
    if (routeHint?.hintStopId) return routeHint.hintStopId;
    if (!linkedStops?.length) return undefined;
    const provider = providersList[0];
    if (provider) {
      const match = linkedStops.find((s) => s.provider === provider);
      if (match) return match.id;
    }
    return linkedStops[0]?.id;
  }, [linkedStops, providersList, routeHint?.hintStopId]);

  const stopsQuery = useRouteStops(routeId, hintStopId);
  const { data: stops } = stopsQuery;
  const alertsQuery = useRouteAlerts(routeId);
  const { data: alerts } = alertsQuery;
  // Attribute only the line's displayed data (route, stop sequence, alerts).
  // linkedStopsQuery is plumbing for hintStopId and carries the unfiltered
  // stop-search fan-out, so it is intentionally excluded here.
  const mergedAttributions = snapshotContributors(
    route
      ? snapshotContributors(
          ...[
            "shortName",
            "longName",
            "mode",
            "color",
            "textColor",
            ...(route.operatorName ? ["operatorName"] : []),
          ].map((field) => contributorsForField(route, field)),
        )
      : [],
    contributorsForRecords([...(stops ?? []), ...(alerts ?? [])]),
  );

  const lineColor = routeColor(route, PRIMARY_BLUE);

  return (
    <Box>
      {/* Header */}
      <PanelDetailHeader onBack={onBack}>
        {routeLoading && !routeHint ? (
          <Skeleton width={120} height={28} />
        ) : route ? (
          <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
            <RouteBadge
              shortName={route.shortName}
              color={route.color}
              textColor={route.textColor}
              mode={route.mode}
              size="medium"
            />
            <Typography
              variant="subtitle1"
              noWrap
              sx={{
                fontWeight: 600,
              }}
            >
              {route.longName}
            </Typography>
          </Box>
        ) : null}
      </PanelDetailHeader>
      {/* Operator */}
      {route?.operatorName && (
        <Typography
          variant="caption"
          sx={{
            color: "text.secondary",
            px: 2,
            pt: 1,
            display: "block",
          }}
        >
          {route.operatorName}
        </Typography>
      )}
      {/* Alerts */}
      {alerts && alerts.length > 0 && (
        <Box sx={{ px: 2, pt: 1 }}>
          <AlertsBanner alerts={alerts} />
        </Box>
      )}
      {/* Stop sequence */}
      <Box sx={{ px: 2, py: 1.5 }}>
        <Typography variant="subtitle2" gutterBottom>
          {t("stops")}
        </Typography>
        {(stopsQuery.isError || stopsQuery.freshness?.isPartial) && (
          <ResultNotice
            tone={stops?.length ? "info" : "error"}
            pending={stopsQuery.isFetching}
            action={{ kind: "retry", label: tc("retry"), onClick: () => void stopsQuery.refetch() }}
          >
            {stopsQuery.isError ? t("couldNotLoadStops") : t("partialStops")}
          </ResultNotice>
        )}
        {stopsQuery.isLoading && !stops ? (
          <Box role="status" aria-label={tc("loading")}>
            {[1, 2, 3, 4, 5, 6].map((i) => (
              <Skeleton key={i} height={36} />
            ))}
          </Box>
        ) : stops?.length ? (
          <Box sx={{ position: "relative", pl: 2.5 }}>
            {/* Vertical connecting line */}
            <Box
              sx={{
                position: "absolute",
                left: 8,
                top: 8,
                bottom: 8,
                width: 3,
                bgcolor: lineColor,
                borderRadius: RADIUS.field,
              }}
            />
            {stops.map((s, idx) => {
              const isCurrent = currentStop ? s.id === currentStop.id : false;
              const { lat, lng } = s;
              // A stop the source cannot place is listed, marked as unplaced, and
              // cannot be opened as a place.
              const placed = lat !== undefined && lng !== undefined;
              const selectable = Boolean(onSelectStop && currentStop && placed);
              return (
                <ClickableRow
                  disabled={!selectable}
                  // biome-ignore lint/suspicious/noArrayIndexKey: stops may contain the same stop multiple times (circular routes)
                  key={`${s.id}-${idx}`}
                  onClick={() => {
                    if (!onSelectStop || !currentStop || lat === undefined || lng === undefined)
                      return;
                    onSelectStop({
                      contributors: snapshotContributors(
                        s.contributors ?? [],
                        route
                          ? contributorsForField(route, "mode")
                          : (currentStop.contributors ?? []),
                      ),
                      fieldContributors: {
                        id: contributorsForField(s, "id"),
                        name: contributorsForField(s, "name"),
                        lat: contributorsForField(s, "lat"),
                        lng: contributorsForField(s, "lng"),
                        modes: route
                          ? contributorsForField(route, "mode")
                          : contributorsForField(currentStop, "modes"),
                      },
                      id: s.id,
                      name: s.name,
                      lat,
                      lng,
                      modes: route?.mode ? [route.mode] : currentStop.modes,
                      provider: providersList[0] ?? currentStop.provider,
                    });
                  }}
                  sx={{
                    display: "flex",
                    alignItems: "center",
                    gap: 1,
                    py: 0.75,
                    cursor: selectable ? "pointer" : "default",
                    position: "relative",
                    ...(selectable ? { "&:hover": { bgcolor: "action.hover" } } : {}),
                    borderRadius: RADIUS.field,
                  }}
                >
                  {/* Stop dot; an unplaced stop gets a grey ring instead of the line colour. */}
                  <Box
                    sx={{
                      position: "absolute",
                      left: -16,
                      width: isCurrent ? 14 : 10,
                      height: isCurrent ? 14 : 10,
                      borderRadius: RADIUS.full,
                      bgcolor: isCurrent ? lineColor : "background.paper",
                      border: "3px solid",
                      borderColor: placed ? lineColor : "action.disabled",
                      zIndex: 1,
                    }}
                  />
                  <Typography
                    variant="body2"
                    sx={{
                      color: isCurrent ? "text.primary" : "text.secondary",
                      fontWeight: isCurrent ? 700 : 400,
                    }}
                  >
                    {s.name}
                  </Typography>
                  {!placed && (
                    <Typography
                      variant="caption"
                      sx={{
                        color: "text.secondary",
                        fontStyle: "italic",
                      }}
                    >
                      {t("stopNotPlaced")}
                    </Typography>
                  )}
                  {s.platformCode && (
                    <Typography
                      variant="caption"
                      sx={{
                        color: "text.secondary",
                      }}
                    >
                      {t("platform")} {s.platformCode}
                    </Typography>
                  )}
                </ClickableRow>
              );
            })}
          </Box>
        ) : !stopsQuery.isError && !stopsQuery.freshness?.isPartial ? (
          <Typography variant="body2" color="textSecondary">
            {t("stopSequenceNotAvailable")}
          </Typography>
        ) : null}
      </Box>
      {/* Attribution */}
      <AttributionStrip
        attributions={mergedAttributions}
        variant="panel-header"
        label={tc("dataSources")}
      />
    </Box>
  );
}
