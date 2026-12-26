"use client";

import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import Typography from "@mui/material/Typography";
import { formatMeasurementDistance, useNavigationStore, useSettingsStore } from "@openmapx/core";
import type { MobileNavigationSession } from "@openmapx/core/navigation";
import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { useLocale, useTranslations } from "next-intl";
import Dialog from "@/components/ui/Dialog";
import type { OfflineRouteCoverage } from "@/lib/navigation/offlineRouteCoverage";

interface Props {
  session: MobileNavigationSession;
  coverage: OfflineRouteCoverage;
  onResume: () => void;
  onDiscard: () => void;
}

export function NavigationSessionResumeDialog({ session, coverage, onResume, onDiscard }: Props) {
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

  const { journey } = session.payload.startPackage;
  const arrivedAtParking = session.status === "arrived";
  const ground = session.kind === "ground" ? session.payload.startPackage : null;
  const itinerary =
    session.kind === "transit"
      ? (session.payload.startPackage.itinerary as unknown as TripItinerary)
      : null;
  const details = ground
    ? [formatMeasurementDistance(ground.route.distance, units, locale), coverageText]
    : [];

  return (
    <Dialog open maxWidth="xs" fullWidth data-testid="navigation-session-resume-dialog">
      <DialogTitle>{t("offlineResumeTitle")}</DialogTitle>
      <DialogContent dividers>
        {arrivedAtParking ? (
          <>
            <Typography>{t("walkToDestination")}</Typography>
            <Typography sx={{ overflowWrap: "anywhere" }}>
              {journey?.waypoints.at(-1)?.label}
            </Typography>
            {offline && <Alert severity="info">{t("offlineRoutingNotSupported")}</Alert>}
          </>
        ) : (
          <>
            <Typography variant="body1" sx={{ mb: 1, overflowWrap: "anywhere" }}>
              {ground?.route.summary ??
                itinerary?.legs.at(-1)?.to.name ??
                t(offline ? "offlineRouteContinuation" : "resumeRouteContinuation")}
            </Typography>
            {details.map(
              (detail) =>
                detail && (
                  <Typography key={detail} variant="body2" sx={{ color: "text.secondary" }}>
                    {detail}
                  </Typography>
                ),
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
