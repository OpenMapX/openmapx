"use client";

import ExpandLessIcon from "@mui/icons-material/ExpandLess";
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import TerrainIcon from "@mui/icons-material/Terrain";
import Box from "@mui/material/Box";
import CircularProgress from "@mui/material/CircularProgress";
import Divider from "@mui/material/Divider";
import Typography from "@mui/material/Typography";
import type { Route } from "@openmapx/core";
import { useCapabilities, useElevation } from "@openmapx/core";
import { snapshotContributors } from "@openmapx/mobility-core/contributors";
import dynamic from "next/dynamic";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { AttributionStrip } from "@/components/ui/AttributionStrip";
import { ClickableRow } from "@/components/ui/ClickableRow";
import { BRAND, transitionFor } from "@/integration-api/runtime/theme";
import { ElevationStats } from "./ElevationStats";
import { useSyncElevationHoverPoints } from "./useSyncElevationHoverPoints";

const ElevationChart = dynamic(() => import("./ElevationChart").then((m) => m.ElevationChart), {
  ssr: false,
  loading: () => <Box sx={{ width: "100%", height: 160 }} />,
});

interface ElevationProfileProps {
  route: Route;
  units: "metric" | "imperial";
}

export function ElevationProfile({ route, units }: ElevationProfileProps) {
  const { data } = useCapabilities();
  if (route.mode === "driving" && !data?.features.elevationSampling) return null;
  return <AvailableElevationProfile route={route} units={units} />;
}

function AvailableElevationProfile({ route, units }: ElevationProfileProps) {
  const t = useTranslations("elevation");
  const [expanded, setExpanded] = useState(false);

  // Auto-expand for walking/cycling when significant elevation
  const shouldAutoExpand = route.mode !== "driving";

  const { data: profile, isLoading } = useElevation({
    route,
    enabled: expanded || shouldAutoExpand,
  });

  // Auto-expand for walking/cycling if there's significant elevation change
  const [autoExpandedFor, setAutoExpandedFor] = useState<typeof profile>(null);
  if (
    shouldAutoExpand &&
    profile &&
    profile.stats.totalAscent > 50 &&
    autoExpandedFor !== profile
  ) {
    setAutoExpandedFor(profile);
    setExpanded(true);
  }

  // Sync points to hover context whenever profile changes
  useSyncElevationHoverPoints(profile?.points);

  // If no elevation data is available and not loading, hide entirely. A driving
  // profile is only requested once the row is opened.
  if (!isLoading && !profile && (expanded || shouldAutoExpand)) return null;

  const hasData = profile && profile.points.length >= 2;

  return (
    <Box>
      <Divider />
      <ClickableRow
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        sx={{
          display: "flex",
          alignItems: "center",
          gap: 1,
          borderRadius: 0,
          px: 2,
          py: 1,
          "&:hover": { bgcolor: "action.hover" },
          transition: transitionFor("background-color"),
          userSelect: "none",
        }}
      >
        <TerrainIcon fontSize="small" sx={{ color: BRAND }} />
        <Typography
          variant="body2"
          sx={{
            fontWeight: 500,
            flex: 1,
          }}
        >
          {t("title")}
        </Typography>
        {hasData && !expanded && <ElevationStats stats={profile.stats} units={units} compact />}
        {isLoading && <CircularProgress size={14} sx={{ color: BRAND }} />}
        {expanded ? (
          <ExpandLessIcon fontSize="small" sx={{ color: "text.secondary" }} />
        ) : (
          <ExpandMoreIcon fontSize="small" sx={{ color: "text.secondary" }} />
        )}
      </ClickableRow>
      {hasData && (
        <Box sx={{ px: 2, pb: 1 }}>
          <AttributionStrip
            attributions={snapshotContributors(profile.contributors ?? [])}
            variant="plain"
          />
        </Box>
      )}
      {expanded && hasData && (
        <Box sx={{ px: 1, pb: 1 }}>
          <Box sx={{ px: 1, pb: 0.75 }}>
            <ElevationStats stats={profile.stats} units={units} />
          </Box>
          <ElevationChart
            points={profile.points}
            mode={route.mode as "driving" | "walking" | "cycling"}
            units={units}
          />
        </Box>
      )}
      {expanded && isLoading && (
        <Box sx={{ display: "flex", justifyContent: "center", py: 2 }}>
          <CircularProgress size={24} sx={{ color: BRAND }} />
        </Box>
      )}
    </Box>
  );
}
