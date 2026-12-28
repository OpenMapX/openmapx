"use client";

import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import Typography from "@mui/material/Typography";
import { formatMeasurementDistance, useNavigationStore, useSettingsStore } from "@openmapx/core";
import { useLocale, useTranslations } from "next-intl";
import Dialog from "@/components/ui/Dialog";
import type { OfflineRouteCoverage } from "@/lib/navigation/offlineRouteCoverage";
import type { TripOffer } from "@/lib/navigation/trip/tripCheckpoint";

interface Props {
  offer: TripOffer;
  coverage: OfflineRouteCoverage;
  onResume: () => void;
  onDiscard: () => void;
}

export function NavigationSessionResumeDialog({ offer, coverage, onResume, onDiscard }: Props) {
  const t = useTranslations("navigation");
  const locale = useLocale();
  const units = useSettingsStore((s) => s.units);
  // Offline map coverage and offline rerouting only matter without a connection.
  const offline = useNavigationStore((s) => s.connectivity === "offline");
  const coverageText = !offline
    ? null
    : coverage.kind === "covered"
      ? t("offlineCoverageCovered")
      : coverage.kind === "route-line-only"
        ? t("offlineRouteLineOnly")
        : t("offlineMapNotDownloaded");

  const { arrivedAtParking, shared, title, route } = offer;
  const details = route
    ? [formatMeasurementDistance(route.distance, units, locale), coverageText]
    : [];

  return (
    <Dialog open maxWidth="xs" fullWidth data-testid="navigation-session-resume-dialog">
      <DialogTitle>{t("offlineResumeTitle")}</DialogTitle>
      <DialogContent dividers>
        {arrivedAtParking ? (
          <>
            <Typography>{t("walkToDestination")}</Typography>
            <Typography sx={{ overflowWrap: "anywhere" }}>{title}</Typography>
            {offline && <Alert severity="info">{t("offlineRoutingNotSupported")}</Alert>}
          </>
        ) : (
          <>
            <Typography variant="body1" sx={{ mb: 1, overflowWrap: "anywhere" }}>
              {title ?? t(offline ? "offlineRouteContinuation" : "resumeRouteContinuation")}
            </Typography>
            {details.map(
              (detail) =>
                detail && (
                  <Typography key={detail} variant="body2" sx={{ color: "text.secondary" }}>
                    {detail}
                  </Typography>
                ),
            )}
            {shared && (
              <Typography variant="body2" sx={{ mt: 1 }}>
                {t("shareArrival.resumes")}
              </Typography>
            )}
            {offline && (
              <Alert severity="info" sx={{ mt: 2 }}>
                {t("offlineResumeBody")}
              </Alert>
            )}
          </>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onDiscard} data-testid="navigation-session-discard">
          {t("offlineDiscardRoute")}
        </Button>
        <Button onClick={onResume} variant="contained" data-testid="navigation-session-resume">
          {t("offlineResumeRoute")}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
