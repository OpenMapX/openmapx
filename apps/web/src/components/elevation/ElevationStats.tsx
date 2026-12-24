"use client";

import ArrowDownwardIcon from "@mui/icons-material/ArrowDownward";
import ArrowUpwardIcon from "@mui/icons-material/ArrowUpward";
import LandscapeIcon from "@mui/icons-material/Landscape";
import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import type { ElevationStats as ElevationStatsType } from "@openmapx/core";
import { formatDecimal } from "@openmapx/core";
import { useLocale } from "next-intl";

interface ElevationStatsProps {
  stats: ElevationStatsType;
  units: "metric" | "imperial";
  compact?: boolean;
}

export function formatElevation(metres: number, units: "metric" | "imperial"): string {
  if (units === "imperial") return `${Math.round(metres * 3.28084)} ft`;
  return `${Math.round(metres)} m`;
}

interface StatItemProps {
  icon: React.ReactNode;
  value: string;
  color?: string;
}

function StatItem({ icon, value, color }: StatItemProps) {
  return (
    <Box sx={{ display: "flex", alignItems: "center", gap: 0.5 }}>
      <Box sx={{ display: "flex", color: color ?? "text.secondary", typography: "body2" }}>
        {icon}
      </Box>
      <Typography
        variant="caption"
        sx={{
          fontWeight: 500,
          color: "text.primary",
        }}
      >
        {value}
      </Typography>
    </Box>
  );
}

export function ElevationStats({ stats, units, compact = false }: ElevationStatsProps) {
  const locale = useLocale();
  return (
    <Box sx={{ display: "flex", gap: compact ? 1.5 : 2, flexWrap: "wrap", alignItems: "center" }}>
      <StatItem
        icon={<ArrowUpwardIcon fontSize="inline" />}
        value={`+${formatElevation(stats.totalAscent, units)}`}
        color="success.main"
      />
      <StatItem
        icon={<ArrowDownwardIcon fontSize="inline" />}
        value={`-${formatElevation(stats.totalDescent, units)}`}
        color="error.main"
      />
      {!compact && (
        <>
          <StatItem
            icon={<LandscapeIcon fontSize="inline" />}
            value={`${formatElevation(stats.maxElevation, units)}`}
          />
          <StatItem
            icon={
              <Typography
                variant="caption"
                sx={{
                  color: "text.secondary",
                  fontWeight: 700,
                }}
              >
                %
              </Typography>
            }
            value={`${formatDecimal(stats.averageGrade || 0, 1, locale)}%`}
          />
        </>
      )}
    </Box>
  );
}
