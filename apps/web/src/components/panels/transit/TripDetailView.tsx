"use client";

import Box from "@mui/material/Box";
import Skeleton from "@mui/material/Skeleton";
import Typography from "@mui/material/Typography";
import { routeColor, useRouteAlerts, useVehicleJourney } from "@openmapx/core";
import { contributorsForRecords } from "@openmapx/mobility-core/contributors";
import type { MergedDeparture, TripRemark } from "@openmapx/mobility-core/transit";
import { useTranslations } from "next-intl";
import { AttributionStrip } from "@/components/ui/AttributionStrip";
import { ResultNotice } from "@/components/ui/ResultNotice";
import { BRAND, RADIUS } from "@/integration-api/runtime/theme";
import { stopTransitTime, type TransitClockLocation } from "@/lib/transitTime";
import { PanelDetailHeader } from "../shared/PanelDetailHeader";
import { AlertsBanner } from "./AlertsBanner";
import { DepartureTime } from "./DepartureTime";
import { OccupancyIndicator } from "./OccupancyIndicator";
import { PlatformBadge } from "./PlatformBadge";
import { RemarkChip } from "./RemarkChip";
import { RouteBadge } from "./RouteBadge";

interface TripDetailViewProps {
  departure: MergedDeparture;
  onBack: () => void;
  /** Where the departure leaves from: its time reads in that place's local clock. */
  location?: TransitClockLocation | null;
}

export function TripDetailView({ departure, onBack, location }: TripDetailViewProps) {
  const t = useTranslations("transit");
  const tc = useTranslations("common");
  const journeyQuery = useVehicleJourney(departure.tripId || null, departure.tripIds);
  const { data: journey } = journeyQuery;
  const alertsQuery = useRouteAlerts(departure.route.id);
  const { data: alerts } = alertsQuery;

  const isCanceled = departure.canceled === true;
  const boardStopId = departure.stop?.id;
  const boardLocation =
    location ??
    (boardStopId ? journey?.stops.find((stop) => stop.stopId === boardStopId) : undefined);
  const lineColor = routeColor(departure.route, BRAND);
  // The departure's own details, such as the train number sources write into
  // the line's name, until the trip lookup says more.
  const serviceInfo = journey?.serviceInfo ?? departure.serviceInfo;
  const formationDetails = journey?.formationDetails;
  const mergedAttributions = contributorsForRecords([
    departure,
    serviceInfo,
    formationDetails,
    ...(journey?.stops ?? []),
    ...(alerts ?? []),
  ]);

  return (
    <Box>
      {/* Header */}
      <PanelDetailHeader onBack={onBack}>
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Box sx={{ display: "flex", alignItems: "center", gap: 1, flexWrap: "wrap" }}>
            <RouteBadge
              shortName={departure.route.shortName}
              color={departure.route.color}
              textColor={departure.route.textColor}
              mode={departure.route.mode}
            />
            <Typography
              variant="subtitle1"
              noWrap
              sx={{
                fontWeight: 600,
                flex: 1,
              }}
            >
              {departure.headsign}
            </Typography>
            {departure.occupancy && <OccupancyIndicator level={departure.occupancy} size={20} />}
          </Box>
          <Box
            sx={{ display: "flex", alignItems: "center", gap: 0.75, mt: 0.25, flexWrap: "wrap" }}
          >
            <DepartureTime
              scheduledAt={departure.scheduledAt}
              expectedAt={departure.expectedAt}
              canceled={isCanceled}
              location={boardLocation}
              now={Date.now()}
            />
            {isCanceled && (
              <Typography
                variant="caption"
                sx={{
                  color: "error.main",
                  fontWeight: 600,
                }}
              >
                {t("canceled")}
              </Typography>
            )}
            {departure.platform && (
              <PlatformBadge
                code={departure.platform}
                scheduledCode={departure.scheduledPlatform}
              />
            )}
          </Box>
        </Box>
      </PanelDetailHeader>
      {/* Route alerts */}
      {alerts && alerts.length > 0 && (
        <Box sx={{ px: 2, pt: 1.5 }}>
          <AlertsBanner alerts={alerts} />
        </Box>
      )}
      {/* Trip remarks (all of them — list view shows only the top one) */}
      {departure.remarks && departure.remarks.length > 0 && (
        <Box sx={{ px: 2, pt: 1, display: "flex", flexDirection: "column", gap: 0.5 }}>
          {departure.remarks.map((remark: TripRemark, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: static ordered remark list
            <RemarkChip key={i} remark={remark} />
          ))}
        </Box>
      )}
      {(serviceInfo || formationDetails) && (
        <Box sx={{ px: 2, pt: 1.5, display: "flex", flexDirection: "column", gap: 1.5 }}>
          {serviceInfo && (
            <Box
              sx={{
                border: "1px solid",
                borderColor: "divider",
                borderRadius: RADIUS.card,
                p: 1.5,
                display: "grid",
                gridTemplateColumns: { xs: "1fr", sm: "repeat(2, minmax(0, 1fr))" },
                gap: 1,
              }}
            >
              {serviceInfo.operatorName && (
                <Box>
                  <Typography
                    variant="caption"
                    sx={{
                      color: "text.secondary",
                    }}
                  >
                    {t("operator")}
                  </Typography>
                  <Typography variant="body2">{serviceInfo.operatorName}</Typography>
                </Box>
              )}
              {serviceInfo.trainNumber && (
                <Box>
                  <Typography
                    variant="caption"
                    sx={{
                      color: "text.secondary",
                    }}
                  >
                    {t("trainNumber")}
                  </Typography>
                  <Typography variant="body2">{serviceInfo.trainNumber}</Typography>
                </Box>
              )}
              {serviceInfo.operatorParticipantRef && (
                <Box>
                  <Typography
                    variant="caption"
                    sx={{
                      color: "text.secondary",
                    }}
                  >
                    {t("operatorCode")}
                  </Typography>
                  <Typography variant="body2">{serviceInfo.operatorParticipantRef}</Typography>
                </Box>
              )}
              {serviceInfo.occupancySource === "opentransportdata.swiss/occupancy-forecast" && (
                <Box>
                  <Typography
                    variant="caption"
                    sx={{
                      color: "text.secondary",
                    }}
                  >
                    {t("occupancy")}
                  </Typography>
                  <Typography variant="body2">{t("occupancyForecast")}</Typography>
                </Box>
              )}
            </Box>
          )}

          {formationDetails && (
            <Box
              sx={{
                border: "1px solid",
                borderColor: "divider",
                borderRadius: RADIUS.card,
                p: 1.5,
                display: "flex",
                flexDirection: "column",
                gap: 1.25,
              }}
            >
              <Typography variant="subtitle2">{t("formation")}</Typography>
              <Box
                sx={{
                  display: "grid",
                  gridTemplateColumns: { xs: "1fr", sm: "repeat(2, minmax(0, 1fr))" },
                  gap: 1,
                }}
              >
                {formationDetails.shortFormation && (
                  <Box>
                    <Typography
                      variant="caption"
                      sx={{
                        color: "text.secondary",
                      }}
                    >
                      {t("formationShort")}
                    </Typography>
                    <Typography variant="body2">{formationDetails.shortFormation}</Typography>
                  </Box>
                )}
                {formationDetails.vehicleCount != null && (
                  <Box>
                    <Typography
                      variant="caption"
                      sx={{
                        color: "text.secondary",
                      }}
                    >
                      {t("vehicleCount")}
                    </Typography>
                    <Typography variant="body2">{formationDetails.vehicleCount}</Typography>
                  </Box>
                )}
                {formationDetails.seats != null && (
                  <Box>
                    <Typography
                      variant="caption"
                      sx={{
                        color: "text.secondary",
                      }}
                    >
                      {t("seats")}
                    </Typography>
                    <Typography variant="body2">{formationDetails.seats}</Typography>
                  </Box>
                )}
                {formationDetails.operatorCode && (
                  <Box>
                    <Typography
                      variant="caption"
                      sx={{
                        color: "text.secondary",
                      }}
                    >
                      {t("operatorCode")}
                    </Typography>
                    <Typography variant="body2">{formationDetails.operatorCode}</Typography>
                  </Box>
                )}
              </Box>

              {formationDetails.vehicles?.length ? (
                <Box sx={{ display: "flex", flexDirection: "column", gap: 1 }}>
                  {formationDetails.vehicles.map((vehicle, index) => (
                    <Box
                      key={vehicle.id ?? index}
                      sx={{
                        borderTop: "1px solid",
                        borderColor: "divider",
                        pt: 1,
                        display: "flex",
                        flexDirection: "column",
                        gap: 0.5,
                      }}
                    >
                      <Typography
                        variant="body2"
                        sx={{
                          fontWeight: 600,
                        }}
                      >
                        {vehicle.typeCode || vehicle.typeName || t("vehicle")}{" "}
                        {vehicle.order != null ? `#${vehicle.order}` : ""}
                      </Typography>
                      <Typography
                        variant="caption"
                        sx={{
                          color: "text.secondary",
                        }}
                      >
                        {[
                          vehicle.seatsFirstClass != null
                            ? `${vehicle.seatsFirstClass} ${t("firstClassSeats")}`
                            : null,
                          vehicle.seatsSecondClass != null
                            ? `${vehicle.seatsSecondClass} ${t("secondClassSeats")}`
                            : null,
                          vehicle.bikeSpaces != null
                            ? `${vehicle.bikeSpaces} ${t("bikeSpaces")}`
                            : null,
                          vehicle.wheelchairSpaces != null
                            ? `${vehicle.wheelchairSpaces} ${t("wheelchairSpaces")}`
                            : null,
                          vehicle.hasAirConditioning ? t("airConditioning") : null,
                          vehicle.hasLowFloorAccess ? t("lowFloorAccess") : null,
                          vehicle.hasToilet ? t("toilet") : null,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </Typography>
                    </Box>
                  ))}
                </Box>
              ) : null}
            </Box>
          )}
        </Box>
      )}
      {/* Stop sequence */}
      <Box sx={{ px: 2, py: 1.5 }}>
        <Typography variant="subtitle2" gutterBottom>
          {t("stops")}
        </Typography>
        {(journeyQuery.isError || journeyQuery.freshness?.isPartial) && (
          <ResultNotice
            tone={journey?.stops.length ? "info" : "error"}
            pending={journeyQuery.isFetching}
            action={{
              kind: "retry",
              label: tc("retry"),
              onClick: () => void journeyQuery.refetch(),
            }}
          >
            {journeyQuery.isError ? t("couldNotLoadStops") : t("partialStops")}
          </ResultNotice>
        )}
        {journeyQuery.isLoading && !journey?.stops ? (
          <Box role="status" aria-label={tc("loading")}>
            {[1, 2, 3, 4, 5, 6].map((i) => (
              <Skeleton key={i} height={36} />
            ))}
          </Box>
        ) : journey?.stops.length ? (
          <Box sx={{ position: "relative", pl: 2.5 }}>
            {/* Vertical timeline line */}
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
            {journey.stops.map((stop, i) => {
              const time = stopTransitTime(stop);
              const isRealtime = !!time.expectedAt;
              const isCanceledStop = stop.canceled ?? false;
              const isDeparted = stop.departed ?? false;

              return (
                <Box
                  // biome-ignore lint/suspicious/noArrayIndexKey: stops have no stable key
                  key={i}
                  sx={{
                    display: "flex",
                    alignItems: "center",
                    gap: 1,
                    py: 0.75,
                    opacity: isDeparted ? 0.45 : 1,
                    position: "relative",
                  }}
                >
                  {/* Stop dot */}
                  <Box
                    sx={{
                      position: "absolute",
                      left: -16,
                      width: 10,
                      height: 10,
                      borderRadius: RADIUS.full,
                      bgcolor: isCanceledStop
                        ? "error.main"
                        : isDeparted
                          ? "text.disabled"
                          : "background.paper",
                      border: "2.5px solid",
                      borderColor: isCanceledStop
                        ? "error.main"
                        : isDeparted
                          ? "text.disabled"
                          : lineColor,
                      zIndex: 1,
                    }}
                  />
                  {/* Time + delay */}
                  <Box sx={{ width: 62, textAlign: "right", flexShrink: 0, whiteSpace: "nowrap" }}>
                    <DepartureTime
                      {...time}
                      variant="caption"
                      canceled={isCanceledStop}
                      location={stop}
                    />
                  </Box>
                  {/* Name + platform */}
                  <Box sx={{ flex: 1, minWidth: 0 }}>
                    <Typography
                      variant="body2"
                      sx={{ textDecoration: isCanceledStop ? "line-through" : "none" }}
                      noWrap
                    >
                      {stop.name}
                    </Typography>
                    {isCanceledStop && (
                      <Typography variant="caption" sx={{ color: "error.main", fontWeight: 600 }}>
                        {t("canceled")}
                      </Typography>
                    )}
                    {stop.platform && (
                      <PlatformBadge code={stop.platform} scheduledCode={stop.scheduledPlatform} />
                    )}
                  </Box>
                  {!isDeparted && !isCanceledStop && (
                    <Box
                      sx={{
                        width: 5,
                        height: 5,
                        borderRadius: RADIUS.full,
                        bgcolor: isRealtime ? "success.main" : "text.disabled",
                        flexShrink: 0,
                      }}
                    />
                  )}
                </Box>
              );
            })}
          </Box>
        ) : !journeyQuery.isError && !journeyQuery.freshness?.isPartial ? (
          <Typography variant="body2" color="textSecondary">
            {departure.tripId ? t("stopDetailsLater") : t("stopSequenceNotAvailable")}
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
