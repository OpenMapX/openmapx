"use client";

import ApartmentIcon from "@mui/icons-material/Apartment";
import ListAltIcon from "@mui/icons-material/ListAlt";
import MapIcon from "@mui/icons-material/Map";
import PlaceOutlinedIcon from "@mui/icons-material/PlaceOutlined";
import SatelliteAltIcon from "@mui/icons-material/SatelliteAlt";
import ScreenLockPortraitIcon from "@mui/icons-material/ScreenLockPortrait";
import SettingsIcon from "@mui/icons-material/Settings";
import TrafficOutlinedIcon from "@mui/icons-material/TrafficOutlined";
import Divider from "@mui/material/Divider";
import List from "@mui/material/List";
import { OVERLAY_REGISTRY, useCapabilities, useNavigationStore } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useSatelliteToggle } from "@/lib/navigation/satelliteToggle";
import { ActionRow, OverlayToggleRow, ToggleRow } from "./navMenuRows";
import { ShareArrivalRow } from "./ShareArrival";

export interface NavMenuProps {
  onOpenDirections: () => void;
  onOpenStops: () => void;
  onOverview: () => void;
  onShareArrival: () => void;
  onOpenSettings: () => void;
}

/**
 * The navigation menu: actions (directions, stops, overview, share arrival), map-overlay toggles
 * (traffic, satellite, 3D view), keep-screen-on, and settings.
 * Presentational — the container (sheet on mobile, panel on desktop) owns
 * layout; this owns the rows and their store wiring. Actions contributed by
 * map-control extensions stay in the map controls rather than being duplicated
 * here.
 */
export function NavMenu({
  onOpenDirections,
  onOpenStops,
  onOverview,
  onShareArrival,
  onOpenSettings,
}: NavMenuProps) {
  const t = useTranslations("navigation");
  // The way to a car park starts where the journey ended, with every stop behind.
  const hasStops = useNavigationStore(
    (s) => !s.parkingLeg && (s.journey?.waypoints.length ?? 0) > 2,
  );
  const followsTrack = useNavigationStore((s) => s.followsTrack);
  const keepScreenOn = useNavigationStore((s) => s.keepScreenOn);
  const toggleKeepScreenOn = useNavigationStore((s) => s.toggleKeepScreenOn);
  const satellite = useSatelliteToggle();
  const { isAvailable } = useCapabilities();
  const overlayIds = OVERLAY_REGISTRY.filter((entry) => isAvailable(entry.serviceId)).map(
    (entry) => entry.id,
  );

  return (
    <List disablePadding>
      {!followsTrack && (
        <ActionRow icon={<ListAltIcon />} label={t("menu.directions")} onClick={onOpenDirections} />
      )}
      {hasStops && (
        <ActionRow icon={<PlaceOutlinedIcon />} label={t("menu.stops")} onClick={onOpenStops} />
      )}
      <ActionRow icon={<MapIcon />} label={t("overview")} onClick={onOverview} />
      <ShareArrivalRow onClick={onShareArrival} />

      <Divider component="li" />

      {overlayIds.includes("traffic") && (
        <OverlayToggleRow
          overlayId="traffic"
          icon={<TrafficOutlinedIcon />}
          label={t("menu.showTraffic")}
        />
      )}
      {satellite.available && (
        <ToggleRow
          icon={<SatelliteAltIcon />}
          label={t("menu.showSatellite")}
          checked={satellite.on}
          onToggle={satellite.toggle}
        />
      )}
      {overlayIds.includes("3d-buildings") && (
        <OverlayToggleRow
          overlayId="3d-buildings"
          icon={<ApartmentIcon />}
          label={t("menu.threeDView")}
        />
      )}
      <ToggleRow
        icon={<ScreenLockPortraitIcon />}
        label={t("keepScreenOn")}
        checked={keepScreenOn}
        onToggle={toggleKeepScreenOn}
      />

      <Divider component="li" />

      <ActionRow icon={<SettingsIcon />} label={t("menu.settings")} onClick={onOpenSettings} />
    </List>
  );
}
