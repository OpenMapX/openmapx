"use client";

import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import { formatMeasurementDistance, useNavigationStore, useSettingsStore } from "@openmapx/core";
import { useLocale, useTranslations } from "next-intl";
import { RADIUS } from "@/integration-api/runtime/theme";
import { useLocationAccessStore } from "@/lib/navigation/locationAccessStore";

/**
 * The blocked-location / coasting / weak-GPS / off-the-track / awaiting-first-fix notice. `awaitingFix` depends
 * on `status` and `progress`, so this subscribes to them directly rather than
 * taking them as props from a cold parent — otherwise every fix that arrives
 * (clearing `awaitingFix`, or simply refreshing an already-null `progress`)
 * would have to re-render that parent too. It selects the derived boolean
 * itself, not the `progress` object: `progress` is a brand-new object on
 * every accepted fix, but this notice's rendered text never varies with
 * that fix, so a wide subscription would re-render it ~100 times to display
 * an unchanged string. Selecting the boolean lets Zustand's `Object.is`
 * check skip the re-render once `awaitingFix` settles.
 */
export function NavStatusSlot() {
  const t = useTranslations("navigation");
  const awaitingFix = useNavigationStore((s) => s.status !== "arrived" && s.progress === null);
  const coasting = useNavigationStore((s) => s.coasting);
  const weakGps = useNavigationStore((s) => s.weakGps);
  const denied = useLocationAccessStore((s) => s.denied);
  const locale = useLocale();
  const units = useSettingsStore((s) => s.units);
  // A route is planned again from there; the way back to a track is the traveller's to find.
  const strayed = useNavigationStore((s) =>
    s.followsTrack && s.offRoute && s.progress
      ? formatMeasurementDistance(s.progress.deviationMeters, units, locale)
      : null,
  );

  const offTrack = strayed !== null && !(denied || coasting || weakGps);
  if (!(denied || coasting || weakGps || awaitingFix || offTrack)) return null;

  return (
    <Box
      // The distance changes with every step, too often to be read out each time.
      {...(!offTrack && { role: "status", "aria-live": "polite" })}
      sx={{
        alignSelf: "flex-start",
        bgcolor: "background.paper",
        borderRadius: RADIUS.card,
        px: 1.5,
        py: 0.5,
      }}
    >
      {/* The notices that ask for something stand out more. */}
      <Typography
        variant={denied || offTrack ? "body2" : "caption"}
        sx={{ color: denied || offTrack ? "text.primary" : "text.secondary" }}
      >
        {offTrack
          ? t("offTrack", { distance: strayed })
          : t(
              denied
                ? "locationDenied"
                : coasting
                  ? "estimatedPosition"
                  : weakGps
                    ? "weakGps"
                    : "waitingForGps",
            )}
      </Typography>
    </Box>
  );
}
