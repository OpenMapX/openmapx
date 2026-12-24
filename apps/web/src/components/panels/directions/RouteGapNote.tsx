"use client";

import Alert from "@mui/material/Alert";
import {
  formatOverviewDistance,
  type Route,
  useDirectionsStore,
  useSettingsStore,
} from "@openmapx/core";
import { useLocale, useTranslations } from "next-intl";
import { routeTarget } from "@/lib/directions/routeTarget";
import { routeGaps } from "@/lib/routeGaps";

/** Says when the route begins or ends well away from the chosen places. */
export function RouteGapNote({ route }: { route: Route | undefined }) {
  const t = useTranslations("directions");
  const locale = useLocale();
  const waypoints = useDirectionsStore((s) => s.waypoints);
  const units = useSettingsStore((s) => s.units);
  const { start, end } = routeGaps(
    route?.geometry,
    routeTarget(waypoints[0]),
    routeTarget(waypoints.at(-1)),
  );
  if (!start && !end) return null;
  return (
    <Alert severity="warning" role="status" sx={{ mx: 2, my: 1.5 }}>
      {start &&
        `${t("routeStartsAway", { distance: formatOverviewDistance(start.metres, units, locale) })} `}
      {end &&
        `${t("routeEndsAway", { distance: formatOverviewDistance(end.metres, units, locale) })} `}
      {t("routeGapNotCounted")}
    </Alert>
  );
}
