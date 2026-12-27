"use client";

import ClearIcon from "@mui/icons-material/Clear";
import DirectionsIcon from "@mui/icons-material/Directions";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Typography from "@mui/material/Typography";
import {
  type ElevationProfile,
  formatOverviewDistance,
  geoJsonBBox,
  measureTrack,
  PANEL,
  type UnitSystem,
  useDirectionsStore,
  useImportedGeometryStore,
  useSettingsStore,
  useSidebarStore,
} from "@openmapx/core";
import dynamic from "next/dynamic";
import { useLocale, useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import { ElevationStats } from "@/components/elevation/ElevationStats";
import { useSyncElevationHoverPoints } from "@/components/elevation/useSyncElevationHoverPoints";
import { ClickableRow } from "@/components/ui/ClickableRow";
import { useMap } from "@/integration-api/map/MapContext";
import { type ImportedTrack, importedTracks } from "@/lib/importedTracks";
import type { StartFailure } from "@/lib/navigation/trip/useStartNavigation";
import { RouteStartError } from "../directions/routeCardChrome";
import { LocationCardAction } from "../locationCard";
import { FollowTrackAction } from "./FollowTrackAction";

const ElevationChart = dynamic(
  () => import("@/components/elevation/ElevationChart").then((m) => m.ElevationChart),
  { ssr: false, loading: () => <Box sx={{ width: "100%", height: 160 }} /> },
);

/** Tracks listed at a time. */
const PAGE_SIZE = 100;

/** The tracks of an imported file with their length, their heights and the way to their start. */
export function ImportedFileContent() {
  const t = useTranslations("importedFile");
  const locale = useLocale();
  const units = useSettingsStore((s) => s.units);
  const imported = useImportedGeometryStore((s) => s.imported);
  const { fitBounds } = useMap();
  const all = useMemo(() => (imported ? importedTracks(imported) : []), [imported]);
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const tracks = useMemo(
    () => all.slice(0, visibleCount).map((track) => ({ track, ...measureTrack(track.lines) })),
    [all, visibleCount],
  );
  const [chosen, setChosen] = useState<ImportedTrack | null>(null);
  const [startFailure, setStartFailure] = useState<StartFailure | null>(null);
  const current = tracks.find(({ track }) => track === chosen) ?? tracks[0];

  if (!imported || !current) return null;

  const several = tracks.length > 1;
  const nameOf = (track: ImportedTrack, index: number) =>
    track.name || (several ? t("track", { number: index + 1 }) : imported.name);

  const handleChoose = (track: ImportedTrack) => {
    setChosen(track);
    const box = geoJsonBBox({ type: "MultiLineString", coordinates: track.lines });
    if (box) {
      fitBounds(
        [
          [box[0], box[1]],
          [box[2], box[3]],
        ],
        60,
      );
    }
  };

  const handleDirections = () => {
    const [lng, lat] = current.track.lines[0]?.[0] ?? [];
    if (lng === undefined || lat === undefined) return;
    const name = nameOf(current.track, tracks.indexOf(current));
    useDirectionsStore.getState().openJourney({
      mode: useDirectionsStore.getState().mode,
      waypoints: [
        // An empty origin asks the planner for a fresh fix when it opens.
        { coords: null, label: "" },
        { coords: [lng, lat], label: t("start", { name }) },
      ],
    });
    useSidebarStore.getState().openSidebar(PANEL.DIRECTIONS);
  };

  const handleRemove = () => {
    useSidebarStore.getState().closeSidebar();
    useImportedGeometryStore.getState().clearImported();
  };

  return (
    <Box sx={{ px: 2, py: 2, display: "flex", flexDirection: "column", gap: 1.5 }}>
      <Typography variant="h6" sx={{ overflowWrap: "anywhere" }}>
        {imported.name}
      </Typography>

      <Box sx={{ display: "flex", gap: 1, overflowX: "auto", scrollbarWidth: "none" }}>
        <LocationCardAction
          primary
          icon={<DirectionsIcon />}
          label={t("directions")}
          onClick={handleDirections}
        />
        <FollowTrackAction
          track={current.track}
          heights={current.profile?.stats}
          onResult={setStartFailure}
        />
        <LocationCardAction icon={<ClearIcon />} label={t("remove")} onClick={handleRemove} />
      </Box>
      <RouteStartError error={startFailure} />

      <Box>
        {tracks.map(({ track, distance, profile }, i) => {
          const isCurrent = track === current.track;
          const heading = (
            <>
              <Typography
                variant={isCurrent ? "subtitle2" : "body2"}
                sx={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}
              >
                {several || track.name ? nameOf(track, i) : t("length")}
              </Typography>
              <Typography variant="body2" sx={{ fontWeight: 500, flexShrink: 0, ml: 2 }}>
                {formatOverviewDistance(distance, units, locale)}
              </Typography>
            </>
          );
          return (
            <Box
              // biome-ignore lint/suspicious/noArrayIndexKey: tracks have no stable id
              key={i}
              sx={{ "&:not(:last-child)": { borderBottom: 1, borderColor: "divider" } }}
            >
              {several ? (
                <ClickableRow
                  aria-expanded={isCurrent}
                  onClick={() => handleChoose(track)}
                  sx={{ py: 1.5 }}
                >
                  {heading}
                </ClickableRow>
              ) : (
                <Box sx={{ display: "flex", py: 1 }}>{heading}</Box>
              )}
              {isCurrent && profile && <TrackHeights profile={profile} units={units} />}
            </Box>
          );
        })}
        {all.length > tracks.length && (
          <Button size="small" onClick={() => setVisibleCount((n) => n + PAGE_SIZE)}>
            {t("more", { count: Math.min(PAGE_SIZE, all.length - tracks.length) })}
          </Button>
        )}
      </Box>
    </Box>
  );
}

function TrackHeights({ profile, units }: { profile: ElevationProfile; units: UnitSystem }) {
  useSyncElevationHoverPoints(profile.points);
  return (
    <Box sx={{ pb: 1 }}>
      <Box sx={{ pb: 1 }}>
        <ElevationStats stats={profile.stats} units={units} />
      </Box>
      <ElevationChart points={profile.points} mode="walking" units={units} />
    </Box>
  );
}
