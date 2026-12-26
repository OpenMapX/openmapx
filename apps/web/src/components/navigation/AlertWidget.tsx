"use client";

import PhotoCameraIcon from "@mui/icons-material/PhotoCamera";
import TrainIcon from "@mui/icons-material/Train";
import WarningAmberIcon from "@mui/icons-material/WarningAmber";
import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import {
  formatDuration,
  formatMeasurementDistance,
  incidentTypeLabelKey,
  useSettingsStore,
} from "@openmapx/core";
import type { ActiveRouteAlert, RoadAlertType } from "@openmapx/core/navigation";
import { useLocale, useTranslations } from "next-intl";
import { RADIUS } from "@/integration-api/runtime/theme";

const ICON: Record<RoadAlertType, typeof WarningAmberIcon> = {
  traffic_incident: WarningAmberIcon,
  speed_camera: PhotoCameraIcon,
  railway_crossing: TrainIcon,
  stop: WarningAmberIcon,
  give_way: WarningAmberIcon,
  pedestrian_crossing: WarningAmberIcon,
  traffic_calming: WarningAmberIcon,
  tunnel: WarningAmberIcon,
};

const LABEL_KEY: Record<Exclude<RoadAlertType, "traffic_incident">, string> = {
  speed_camera: "alertSpeedCamera",
  railway_crossing: "alertRailwayCrossing",
  stop: "alertStop",
  give_way: "alertGiveWay",
  pedestrian_crossing: "alertPedestrianCrossing",
  traffic_calming: "alertTrafficCalming",
  tunnel: "alertTunnel",
};

/**
 * Compact approach-alert chip (speed camera, level crossing, …), on screen with
 * its live distance while the alert is ahead.
 */
export function AlertWidget({ alert }: { alert: ActiveRouteAlert }) {
  const t = useTranslations("navigation");
  const locale = useLocale();
  const units = useSettingsStore((s) => s.units);

  const { type, eventType, delaySeconds = 0 } = alert;
  const Icon = ICON[type];
  const baseLabel = t(
    type === "traffic_incident"
      ? incidentTypeLabelKey({ eventType } as Parameters<typeof incidentTypeLabelKey>[0])
      : LABEL_KEY[type],
  );
  const label =
    delaySeconds >= 60 ? `${baseLabel} +${formatDuration(delaySeconds, locale)}` : baseLabel;
  const distanceText = formatMeasurementDistance(alert.distanceMeters, units, locale);

  return (
    <Box
      role="status"
      aria-live="polite"
      sx={{
        alignSelf: "flex-start",
        display: "flex",
        alignItems: "center",
        gap: 1,
        px: 1.5,
        py: 0.75,
        bgcolor: alert.warn ? "error.main" : "background.paper",
        color: alert.warn ? "error.contrastText" : "text.primary",
        borderRadius: RADIUS.card,
        boxShadow: 2,
      }}
    >
      <Icon />
      <Box sx={{ lineHeight: 1.1 }}>
        <Typography variant="body2" sx={{ fontWeight: 600 }}>
          {label}
        </Typography>
        <Typography variant="caption" sx={{ opacity: 0.85 }}>
          {distanceText}
        </Typography>
      </Box>
    </Box>
  );
}
