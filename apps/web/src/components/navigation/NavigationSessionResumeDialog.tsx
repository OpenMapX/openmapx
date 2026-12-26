"use client";

import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import DialogActions from "@mui/material/DialogActions";
import DialogContent from "@mui/material/DialogContent";
import DialogTitle from "@mui/material/DialogTitle";
import Typography from "@mui/material/Typography";
import {
  formatMeasurementDistance,
  type NavigationSessionSnapshot,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import { useLocale, useTranslations } from "next-intl";
import Dialog from "@/components/ui/Dialog";
import type { OfflineRouteCoverage } from "@/lib/navigation/offlineRouteCoverage";

interface Props {
  snapshot: NavigationSessionSnapshot;
  coverage: OfflineRouteCoverage;
  onResume: () => void;
  onDiscard: () => void;
}

export function NavigationSessionResumeDialog({ snapshot, coverage, onResume, onDiscard }: Props) {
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

  return (
    <Dialog open maxWidth="xs" fullWidth data-testid="navigation-session-resume-dialog">
      <DialogTitle>{t("offlineResumeTitle")}</DialogTitle>
      <DialogContent dividers>
        {snapshot.arrivedAtParking ? (
          <>
            <Typography>{t("walkToDestination")}</Typography>
            <Typography sx={{ overflowWrap: "anywhere" }}>
              {snapshot.journey?.waypoints.at(-1)?.label}
            </Typography>
            {offline && <Alert severity="info">{t("offlineRoutingNotSupported")}</Alert>}
          </>
        ) : (
          <>
            <Typography variant="body1" sx={{ mb: 1 }}>
              {snapshot.route.summary ??
                t(offline ? "offlineRouteContinuation" : "resumeRouteContinuation")}
            </Typography>
            <Typography variant="body2" sx={{ color: "text.secondary", mb: 2 }}>
              {formatMeasurementDistance(snapshot.route.distance, units, locale)}
              {coverageText && (
                <>
                  <br />
                  {coverageText}
                </>
              )}
            </Typography>
            {offline && <Alert severity="info">{t("offlineResumeBody")}</Alert>}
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
