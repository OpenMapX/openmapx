"use client";

import DirectionsBikeIcon from "@mui/icons-material/DirectionsBike";
import DirectionsWalkIcon from "@mui/icons-material/DirectionsWalk";
import NavigationIcon from "@mui/icons-material/Navigation";
import ListItemIcon from "@mui/material/ListItemIcon";
import ListItemText from "@mui/material/ListItemText";
import MenuItem from "@mui/material/MenuItem";
import { type ElevationStats, formatDuration, useSettingsStore } from "@openmapx/core";
import { useLocale, useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import Menu from "@/components/ui/Menu";
import type { ImportedTrack } from "@/lib/importedTracks";
import { useMobileRuntime } from "@/lib/mobile/useMobileRuntime";
import { type TrackMode, trackDuration, trackRoute, trackWay } from "@/lib/navigation/trackRoute";
import { tripLocale } from "@/lib/navigation/trip/groundPackage";
import { type StartFailure, useStartNavigation } from "@/lib/navigation/trip/useStartNavigation";
import { primeSpeechSynthesis } from "@/lib/navigation/useNavigationVoice";
import { LocationCardAction } from "../locationCard";

const MODES = [
  { mode: "walking", icon: <DirectionsWalkIcon /> },
  { mode: "cycling", icon: <DirectionsBikeIcon /> },
] as const;

const NOTHING_AVOIDED = {
  avoidHighways: false,
  avoidTolls: false,
  avoidFerries: false,
  avoidClosures: false,
};

/** Guides along a track of an imported file, on foot or by bike. Nothing for one that is no single way. */
export function FollowTrackAction({
  track,
  heights,
  starting,
  onStarting,
  onResult,
}: {
  track: ImportedTrack;
  heights: ElevationStats | undefined;
  starting: boolean;
  onStarting: (starting: boolean) => void;
  /** Called with null while a trip starts and once it has, and with why it could not. */
  onResult: (failure: StartFailure | null) => void;
}) {
  const t = useTranslations("importedFile");
  const locale = useLocale();
  const units = useSettingsStore((s) => s.units);
  const { isInstalledShell, capabilities } = useMobileRuntime();
  const { startGround } = useStartNavigation();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);

  const way = useMemo(() => trackWay(track), [track]);

  if (!way || (isInstalledShell && !capabilities?.followsTracks)) return null;

  const durationOf = (mode: TrackMode) => trackDuration(mode, way.distance, heights);

  const follow = async (mode: TrackMode) => {
    // Browsers let a page speak only if it began to in answer to a tap.
    primeSpeechSynthesis();
    setAnchor(null);
    onResult(null);
    const route = trackRoute(way, { mode, duration: durationOf(mode), endLabel: t("end") });
    onStarting(true);
    const result = await startGround({
      route,
      followsTrack: true,
      mode,
      destinationWaypoints: route.geometry.slice(-1),
      routeSelectionIntent: "userSelected",
      routeOptions: NOTHING_AVOIDED,
      locale: tripLocale(locale),
      units,
    });
    onStarting(false);
    if (!result.ok) onResult(result.code);
  };

  return (
    <>
      <LocationCardAction
        icon={<NavigationIcon />}
        label={t("follow")}
        disabled={starting}
        onClick={(event) => setAnchor(event.currentTarget)}
        menuOpen={anchor !== null}
      />
      <Menu anchorEl={anchor} open={anchor !== null} onClose={() => setAnchor(null)}>
        {MODES.map(({ mode, icon }) => (
          <MenuItem key={mode} onClick={() => void follow(mode)}>
            <ListItemIcon>{icon}</ListItemIcon>
            <ListItemText primary={t(mode)} secondary={formatDuration(durationOf(mode), locale)} />
          </MenuItem>
        ))}
      </Menu>
    </>
  );
}
