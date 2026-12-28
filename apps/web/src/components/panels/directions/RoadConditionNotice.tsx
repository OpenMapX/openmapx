"use client";

import type { SxProps, Theme } from "@mui/material/styles";
import Typography from "@mui/material/Typography";
import { type RoadConditionRouteImpact, roadConditionRouteNotice } from "@openmapx/core";
import { useTranslations } from "next-intl";

/** Says when a planned route may miss closures or other reported road conditions. */
export function RoadConditionNotice({
  impact,
  sx,
}: {
  impact: RoadConditionRouteImpact | undefined;
  sx?: SxProps<Theme>;
}) {
  const t = useTranslations("directions");
  const notice = roadConditionRouteNotice(impact);
  return (
    notice && (
      <Typography
        variant="caption"
        data-testid="road-condition-route-status"
        sx={{ color: "text.secondary", display: "block", mt: 0.25, ...sx }}
      >
        {t(`roadConditionNotice.${notice}`)}
      </Typography>
    )
  );
}
