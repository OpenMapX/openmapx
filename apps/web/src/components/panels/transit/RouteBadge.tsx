"use client";

import Chip from "@mui/material/Chip";
import { routeColor } from "@openmapx/core";
import { readableTextOn } from "@openmapx/core/theme";
import { cssHexColor } from "@openmapx/mobility-core/hex-color";
import type { TransportMode } from "@openmapx/mobility-core/transit";
import { RADIUS } from "@/integration-api/runtime/theme";

interface RouteBadgeProps {
  shortName: string;
  color?: string;
  textColor?: string;
  mode: TransportMode;
  size?: "small" | "medium";
  onClick?: () => void;
}

export function RouteBadge({
  shortName,
  color,
  textColor,
  mode,
  size = "small",
  onClick,
}: RouteBadgeProps) {
  const bg = routeColor({ color, mode });
  const fg = cssHexColor(textColor) ?? readableTextOn(bg);

  return (
    <Chip
      label={shortName}
      size={size}
      onClick={onClick}
      sx={{
        bgcolor: bg,
        color: fg,
        fontWeight: 700,
        borderRadius: RADIUS.small,
        cursor: onClick ? "pointer" : "default",
        "&:hover": onClick ? { opacity: 0.85 } : {},
      }}
    />
  );
}
